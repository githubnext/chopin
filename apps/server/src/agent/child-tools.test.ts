import { afterEach, expect, spyOn, test } from "bun:test";

import { createChildDocuments } from "../chat/children";
import { reading } from "../document-reading.test-fixtures";
import * as Service from "../plan/service";
import { openPlan, seedOpenThread } from "../testing/plan";
import { readingOutput } from "./reading-output";
import { type DocumentRoom, documentTools } from "./tools";
import { testLease } from "../storage/contract-support";

import type { Plan } from "../plan/service";

let plans: Plan[] = [];
afterEach(async () => {
	for (let plan of plans.splice(0)) await Service.close(plan);
});

async function rooted(options: { access?: () => Promise<boolean>; focus?: boolean } = {}) {
	let child = await openPlan("# Child report\n\nOriginal finding.\n", { parent: "Root" });
	let root = await openPlan("# Root\n\nRoot prose.\n");
	plans.push(child.plan, root.plan);
	let rootId = child.channel.parentChannelId!;
	let committedAtBroadcast: string[] = [];
	let server = {
		publish(_topic: string, data: string) {
			let frame = JSON.parse(data) as { kind: string };
			if (frame.kind === "plan:update") {
				committedAtBroadcast.push(child.plan.persistence.committedSource);
			}
			child.server.publish(_topic, data);
		},
	} as unknown as typeof child.server;
	let children = createChildDocuments({
		rootId,
		repositoryId: "R_test",
		channels: child.backend.storage.channels,
		server,
		withChildPlan: async (_id, action) => action(child.plan),
	});
	let room: DocumentRoom = {
		id: rootId,
		plan: root.plan,
		server: root.server,
		publish: async () => {
			throw new Error("the root document must not change");
		},
		persist: () => Service.persist(root.plan),
		exclusive: action => Service.exclusive(root.plan, action),
		anchors() {},
		changes() {},
		children,
		focusedChild: () => options.focus ? child.channel.id : undefined,
	};
	let owner = {
		signal: new AbortController().signal,
		revalidate: options.access ?? (async () => true),
	};
	let call = async (
		name: keyof typeof documentTools,
		input: unknown,
		abortSignal?: AbortSignal,
	) => {
		let output = await documentTools[name].execute!(input as never, {
			context: { room, owner, repository: { id: "R_test" } },
			toolCallId: "call",
			messages: [],
			abortSignal,
		} as never);
		let text = String(output);
		return text.startsWith("Error:") ? text : JSON.parse(text);
	};
	return { child, root, rootId, room, call, committedAtBroadcast };
}

test("root ask refuses child-focused choices before creating a decision", async () => {
	let { call, root } = await rooted({ focus: true });
	expect(await call("ask", {})).toMatchObject({ ok: false, reason: "child-decision-unavailable" });
	expect(root.plan.records.size).toBe(0);
});

test("reply_comment refuses a child-thread solicitation before publishing it", async () => {
	let { call, child, root, room } = await rooted();
	let thread = seedOpenThread(child.plan);
	root.plan.chat.acting = thread;
	root.plan.chat.actingChannel = child.channel.id;
	let before = structuredClone(child.plan.threads.get(thread));
	room.checkReply = async () => false;
	expect(await call("reply_comment", { thread, text: "Which option should we use?" }))
		.toMatchObject({ ok: false, reason: "inline-decision-required" });
	expect(child.plan.threads.get(thread)).toEqual(before);
});

test("list_children lists the root's children without focus", async () => {
	let { call, child } = await rooted();
	expect((await call("list_children", {})).children).toEqual([
		{ id: child.channel.id, title: "Test plan", createdAt: child.channel.createdAt.toISOString() },
	]);
});

test("list_children marks the child the current turn is focused on", async () => {
	let { call } = await rooted({ focus: true });
	expect((await call("list_children", {})).children[0].focused).toBe(true);
});

test("read_child returns the child's revision, source, and addressable blocks", async () => {
	let { call, child } = await rooted();
	let read = await call("read_child", { child: child.channel.id });
	expect(read.child).toEqual({ id: child.channel.id, title: "Test plan" });
	expect(read.source).toContain("Original finding.");
	expect(read.revision).toBe(child.plan.revision);
	expect(read.blocks.length).toBeGreaterThan(0);
});

test("read_child keeps its structured result and the model reads it in parts that name the child", async () => {
	let { call, child } = await rooted();
	let id = child.channel.id;
	let read = await call("read_child", { child: id, offset: 1, limit: 2 });
	expect(read.source).toBe("# Child report\n\nOriginal finding.\n");
	expect(read.child).toEqual({ id, title: expect.any(String) });
	let model = (input: Record<string, unknown>) =>
		reading(readingOutput({ toolName: "read_child", input, output: JSON.stringify(read) })!);

	let first = model({ child: id, offset: 1, limit: 2 });
	expect(first.fields.child).toBe(id);
	expect(first.source).toBe("# Child report\n\n");
	expect(first.next).toEqual({ child: id, offset: 3 });
	let rest = model({ child: id, offset: 3 });
	expect(rest.source).toBe("Original finding.\n");
	expect(rest.next).toBeUndefined();
	let errors = spyOn(console, "error").mockImplementation(() => {});
	try {
		expect(await call("read_child", { child: id, offset: 4 })).toContain("outside the document");
		expect(await call("read_child", { child: id, column: 2 })).toContain("pass `offset` with it");
		expect(await call("read_child", { child: id, extra: true })).toContain("unexpected field");
	} finally {
		errors.mockRestore();
	}
});

test("edit_child commits the child before broadcasting and leaves the root alone", async () => {
	let { call, child, root, committedAtBroadcast } = await rooted();
	let read = await call("read_child", { child: child.channel.id });
	let rootSource = await Service.readCurrentDocument(root.plan);
	let result = await call("edit_child", {
		child: child.channel.id,
		revision: read.revision,
		operations: [{ op: "insert", index: read.blocks.length - 1, source: "Planner note." }],
	});
	expect(result.ok).toBe(true);
	expect(result.child).toBe(child.channel.id);
	expect(child.plan.persistence.committedSource).toContain("Planner note.");
	expect(committedAtBroadcast).toHaveLength(1);
	expect(committedAtBroadcast[0]).toContain("Planner note.");
	expect(await Service.readCurrentDocument(root.plan)).toEqual(rootSource);
});

test("edit_child refuses a stale revision and writes nothing", async () => {
	let { call, child, committedAtBroadcast } = await rooted();
	let before = child.plan.persistence.committedSource;
	let result = await call("edit_child", {
		child: child.channel.id,
		revision: child.plan.revision + 5,
		operations: [{ op: "insert_root", source: "Nope." }],
	});
	expect(result.ok).toBe(false);
	expect(child.plan.persistence.committedSource).toBe(before);
	expect(committedAtBroadcast).toEqual([]);
});

test("edit_child refuses once the root is archived while the edit waits its turn", async () => {
	let { call, child, rootId, committedAtBroadcast } = await rooted();
	let read = await call("read_child", { child: child.channel.id });
	let before = child.plan.persistence.committedSource;
	let release!: () => void;
	let gate = new Promise<void>(resolve => release = resolve);
	let busy = Service.exclusive(child.plan, () => gate);
	let editing = call("edit_child", {
		child: child.channel.id,
		revision: read.revision,
		operations: [{ op: "insert_root", source: "Too late." }],
	});
	await Bun.sleep(10);
	await child.storage.channels.archive({
		id: rootId,
		now: new Date(),
		lease: await testLease(child.storage),
	});
	release();
	await busy;
	expect(await editing).toContain("no such child document");
	expect(child.plan.persistence.committedSource).toBe(before);
	expect(committedAtBroadcast).toEqual([]);
});

test("anchor_child anchors through the child's own persistence and refuses a stale revision", async () => {
	let { call, child } = await rooted();
	let read = await call("read_child", { child: child.channel.id });
	let stale = await call("anchor_child", {
		child: child.channel.id,
		revision: read.revision + 1,
		anchors: [{ thread: "T", blocks: [] }],
	});
	expect(stale).toMatchObject({ ok: false, reason: "stale" });
	let unknown = await call("anchor_child", {
		child: child.channel.id,
		revision: read.revision,
		anchors: [{ thread: "missing", blocks: [] }],
	});
	expect(unknown).toMatchObject({ ok: false, reason: "invalid" });
});

test("child tools refuse the root, a foreign id, and a malformed id", async () => {
	let { call, rootId } = await rooted();
	for (let target of [rootId, crypto.randomUUID()]) {
		expect(await call("read_child", { child: target })).toContain("no such child document");
	}
	expect(await call("read_child", { child: "../root" })).toContain("`child` must be");
});

test("child tools point a document this one created to orchestrate, and no other document", async () => {
	let { call, child, rootId } = await rooted();
	let storage = child.backend.storage;
	let fields = {
		repositoryId: "R_test",
		repositoryOwner: "owner",
		repositoryName: "repository",
		createdBy: "U_test",
		now: new Date(),
	};
	let created = await storage.channels.create({
		...fields,
		id: crypto.randomUUID(),
		title: "Login",
		createdFrom: rootId,
	});
	let archived = await storage.channels.create({
		...fields,
		id: crypto.randomUUID(),
		title: "Checkout",
		createdFrom: rootId,
	});
	await storage.channels.archive({ id: archived.id, now: new Date(), lease: child.lease });
	let unrelated = await storage.channels.create({
		...fields,
		id: crypto.randomUUID(),
		title: "Made by a person",
	});
	let errors = spyOn(console, "error").mockImplementation(() => {});
	try {
		let calls = (id: string) => [
			call("read_child", { child: id }),
			call("edit_child", {
				child: id,
				revision: 0,
				operations: [{ op: "insert_root", source: "x" }],
			}),
			call("anchor_child", { child: id, revision: 0, anchors: [{ thread: "T", blocks: [] }] }),
		];
		for (let refused of await Promise.all(calls(created.id))) {
			expect(refused).toBe(
				`Error: ${created.id} is not nested in this document: it is a separate document this one `
					+ "created, with its own Chat and Planner. Read it with `orchestrate` "
					+ `{"operation":"read","target":"${created.id}"}, and change it by sending its Planner `
					+ "an `orchestrate` `instruct`.",
			);
		}
		for (let id of [archived.id, unrelated.id]) {
			for (let refused of await Promise.all(calls(id))) {
				expect(refused).toBe("Error: no such child document nested in this document");
			}
		}
	} finally {
		errors.mockRestore();
	}
});

test("the child tools and orchestrate say which documents each reaches, and where the others are read", () => {
	let text = (name: keyof typeof documentTools) =>
		String(documentTools[name].description).replace(/\s+/g, " ");
	expect(text("list_children")).toContain("List the documents nested in this one");
	expect(text("list_children")).toContain("`orchestrate` `list` lists those");
	expect(text("read_child")).toContain(
		"A document this one created is separate, not nested; read it with `orchestrate` `read`.",
	);
	expect(text("edit_child")).toContain("nor a document this one created");
	expect(text("anchor_child")).toContain("in one nested document");
	expect(text("orchestrate")).toContain(
		"They are separate documents, not nested in this one, so the child tools do not reach them.",
	);
	expect(text("orchestrate")).toContain(
		"`read` reads one created `target` exactly as `read_plan` reads this one",
	);
});

test("every child tool refuses once the Planner owner loses repository access", async () => {
	let allowed = true;
	let { call, child } = await rooted({ access: async () => allowed });
	let read = await call("read_child", { child: child.channel.id });
	allowed = false;
	let before = child.plan.persistence.committedSource;
	expect(await call("list_children", {})).toContain("repository access could not be confirmed");
	expect(await call("read_child", { child: child.channel.id })).toContain("could not be confirmed");
	expect(
		await call("edit_child", {
			child: child.channel.id,
			revision: read.revision,
			operations: [{ op: "insert_root", source: "x" }],
		}),
	).toContain("could not be confirmed");
	expect(
		await call("anchor_child", {
			child: child.channel.id,
			revision: read.revision,
			anchors: [{ thread: "T", blocks: [] }],
		}),
	).toContain("could not be confirmed");
	expect(child.plan.persistence.committedSource).toBe(before);
});

test("child tools refuse without a Planner owner", async () => {
	let { child, root } = await rooted();
	let opened: string[] = [];
	let children = {
		list: async () => [],
		resolve: async () => undefined,
		open: async (id: string) => opened.push(id),
	};
	let output = await documentTools.read_child.execute!({ child: child.channel.id } as never, {
		context: { room: { id: "x", plan: root.plan, children }, repository: { id: "R_test" } },
		toolCallId: "call",
		messages: [],
	} as never);
	expect(String(output)).toContain("repository access could not be confirmed");
	expect(opened).toEqual([]);
});

test("child tools are unavailable in a room without children", async () => {
	let bare = await openPlan("# Child\n", { parent: "Root" });
	plans.push(bare.plan);
	let output = await documentTools.list_children.execute!({} as never, {
		context: {
			room: { id: bare.channel.id, plan: bare.plan },
			owner: { signal: new AbortController().signal, revalidate: async () => true },
		},
		toolCallId: "call",
		messages: [],
	} as never);
	expect(String(output)).toContain("child documents are unavailable");
});

test("an unexpected storage failure reaches the model as a generic refusal", async () => {
	let { call, child } = await rooted();
	let original = console.error;
	console.error = () => {};
	let list = child.backend.storage.channels.children;
	child.backend.storage.channels.children = async () => {
		throw new Error("connection to 10.0.0.5:5432 refused password=hunter2");
	};
	try {
		let text = await call("list_children", {});
		expect(text).toBe("Error: child documents are temporarily unavailable");
	} finally {
		child.backend.storage.channels.children = list;
		console.error = original;
	}
});

test("reply_comment in a child hides an unexpected storage failure from the model", async () => {
	let { call, child, root } = await rooted();
	let thread = seedOpenThread(child.plan);
	root.plan.chat.acting = thread;
	root.plan.chat.actingChannel = child.channel.id;
	let original = console.error;
	console.error = () => {};
	let get = child.backend.storage.channels.get;
	child.backend.storage.channels.get = async () => {
		throw new Error("connection to 10.0.0.5:5432 refused password=hunter2");
	};
	try {
		let text = await call("reply_comment", { thread, text: "Done." });
		expect(text).toBe("Error: child documents are temporarily unavailable");
	} finally {
		child.backend.storage.channels.get = get;
		console.error = original;
		root.plan.chat.actingChannel = undefined;
	}
});

test("reply_comment in a child keeps its intentional refusals", async () => {
	let { call, child, root } = await rooted({ access: async () => false });
	let thread = seedOpenThread(child.plan);
	root.plan.chat.acting = thread;
	root.plan.chat.actingChannel = child.channel.id;
	let original = console.error;
	console.error = () => {};
	try {
		let text = await call("reply_comment", { thread, text: "Done." });
		expect(text).toBe("Error: the Planner's repository access could not be confirmed");
	} finally {
		console.error = original;
		root.plan.chat.actingChannel = undefined;
	}
});

test("edit_child attributes the edit to the child thread the root turn is acting on", async () => {
	let { call, child, root } = await rooted();
	let thread = seedOpenThread(child.plan);
	root.plan.chat.acting = thread;
	root.plan.chat.actingChannel = child.channel.id;
	let read = await call("read_child", { child: child.channel.id });
	await call("edit_child", {
		child: child.channel.id,
		revision: read.revision,
		operations: [{ op: "insert", index: read.blocks.length - 1, source: "Attributed." }],
	});
	expect(child.plan.threads.get(thread)?.result).toBeDefined();
});

test("edit_child does not attribute a root thread's turn to the child", async () => {
	let { call, child, root } = await rooted();
	let thread = seedOpenThread(child.plan);
	root.plan.chat.acting = thread;
	root.plan.chat.actingChannel = undefined;
	let read = await call("read_child", { child: child.channel.id });
	await call("edit_child", {
		child: child.channel.id,
		revision: read.revision,
		operations: [{ op: "insert", index: read.blocks.length - 1, source: "Unattributed." }],
	});
	expect(child.plan.threads.get(thread)?.result).toBeUndefined();
});
