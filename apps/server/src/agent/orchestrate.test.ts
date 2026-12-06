import { describe, expect, test } from "bun:test";

import { MemoryStorage } from "../storage/memory/adapter";
import { testLease } from "../storage/contract-support";
import { createDocument } from "../mcp/hosted";
import * as Service from "../plan/service";
import { openPlan } from "../testing/plan";
import * as edit from "../plan/edit";
import {
	buildState,
	INTERRUPT_MS,
	MAX_OPEN,
	orchestrate,
	orchestrateArguments,
} from "./orchestrate";
import { INDEX_HEADING, indexBody, writeIndex } from "./orchestrate-index";
import { documentRoom } from "./heading-harness.test-fixtures";
import { readingOutput } from "./reading-output";
import { reading } from "../document-reading.test-fixtures";
import { laterTimers } from "../testing/decisions";

import type { AuthenticatedSession } from "../auth/session";
import type { Repository } from "../github/client";
import type { PlannerInvocation } from "../mcp/hosted";
import type { InvokePlannerError } from "../mcp";
import type { Placed } from "../chat/service";
import type { NewDocumentArguments } from "./new-documents";
import type {
	BuildState,
	CreatedDocumentState,
	CreatedPlanState,
	IndexWriter,
	OrchestrateArguments,
	OrchestrateDeps,
	PlannerState,
} from "./orchestrate";
import type { BuildRequest } from "@chopin/protocol/implementation";
import type { Server } from "bun";
import type { SocketData } from "../wire";

const NOW = new Date("2026-11-16T12:00:00.000Z");
const HEAD = "0123456789abcdef0123456789abcdef01234567";

let brief = {
	goal: "Verify one part of the app.",
	constraints: [],
	settledDecisions: [],
	openQuestions: [],
	repositoryFindings: [],
};

function piece(key: string, title: string, instruction?: string): NewDocumentArguments {
	return {
		idempotencyKey: key,
		title,
		brief,
		document: `# ${title}\n\nOne part of the app.\n`,
		...(instruction ? { instruction } : {}),
	};
}

function login(): AuthenticatedSession {
	return {
		session: { id: "session-U_mona", userId: "U_mona" },
		user: { id: "U_mona", login: "mona", avatarUrl: "", createdAt: NOW, updatedAt: NOW },
	} as unknown as AuthenticatedSession;
}

function repository(push = true): Repository {
	return {
		id: "R_app",
		owner: "octo",
		name: "app",
		fullName: "octo/app",
		private: true,
		url: "https://github.test/octo/app",
		defaultBranch: "trunk",
		permissions: { pull: true, push, admin: false },
	};
}

async function fixture(
	options: {
		push?: boolean;
		refuse?: Record<string, InvokePlannerError>;
		/** Where each titled document's Chat places an instruction that interrupts. */
		place?: Record<string, Placed>;
	} = {},
) {
	let storage = new MemoryStorage();
	await storage.users.put({ id: "U_mona", login: "mona", avatarUrl: "", now: NOW });
	let fields = {
		repositoryId: "R_app",
		repositoryOwner: "octo",
		repositoryName: "app",
		createdBy: "U_mona",
		now: NOW,
	};
	let source = await storage.channels.create({
		...fields,
		id: crypto.randomUUID(),
		title: "Whole app",
	});
	let invocations: PlannerInvocation[] = [];
	let planners = new Map<string, PlannerState>();
	let builds = new Map<string, BuildState>();
	let plans = new Map<string, CreatedPlanState>();
	let held: string[] = [];
	let lease = await testLease(storage);
	let push = options.push ?? true;
	let deps: OrchestrateDeps = {
		channel: id => storage.channels.get(id),
		deleting: () => false,
		login: async () => login(),
		repository: async () => repository(push),
		branchHead: async () => HEAD,
		origin: async () => undefined,
		created: async () => undefined,
		create: (creator, input) => createDocument({ storage, clock: () => NOW }, {}, creator, input),
		modelChoice: async () => undefined,
		invoke: async input => {
			invocations.push(input);
			let refusal = options.refuse?.[input.channel.title];
			if (refusal) return refusal;
			input.orchestrated?.interrupt?.(
				options.place?.[input.channel.title]
					?? { kind: "next", interrupted: false, started: Promise.resolve(true) },
			);
			return undefined;
		},
		refusal: async code => code === "planner-not-attached" ? "Its machine is away." : undefined,
		appOrigin: "https://chopin.test",
		createdFrom: (sourceId, limit) => storage.channels.createdFrom(sourceId, limit),
		planner: id => planners.get(id) ?? "stopped",
		build: async id => builds.get(id) ?? "not built",
		planState: async id => plans.get(id),
		holdPlan: async (id, action) => {
			held.push(id);
			let plan = await Service.open(id, {
				documentTitles: true,
				storage,
				lease: () => lease,
				fatal: err => {
					throw err;
				},
			}, { publish() {} } as unknown as Server<SocketData>);
			try {
				return await action(plan);
			} finally {
				await Service.close(plan);
			}
		},
	};
	let indexed: Array<{ documents: CreatedDocumentState[]; create: boolean }> = [];
	let index: IndexWriter = async (documents, create) => {
		indexed.push({ documents, create });
		return create ? { state: "written" } : { state: "absent" };
	};
	let call = (args: OrchestrateArguments) =>
		orchestrate(deps, {
			sourceId: source.id,
			creator: { userId: "U_mona", handle: "mona" },
			arguments: args,
			announce: async () => {},
			index,
		});
	let open = async (...documents: NewDocumentArguments[]) => {
		let result = await call({ operation: "open", documents });
		if (!result.ok || result.operation !== "open") throw new Error("open failed");
		return result.documents.map(document => {
			if (!document.ok) throw new Error(document.message);
			return document.document;
		});
	};
	return {
		storage,
		source,
		fields,
		deps,
		invocations,
		planners,
		builds,
		plans,
		held,
		lease,
		indexed,
		call,
		open,
	};
}

/** Documents created at the same moment are listed in no promised order. */
function byTitle<T extends { title: string }>(documents: T[]): T[] {
	return documents.toSorted((left, right) => left.title.localeCompare(right.title));
}

describe("orchestrate arguments", () => {
	test("take each operation's own fields only", () => {
		expect(orchestrateArguments({ operation: "list" })).toEqual({ operation: "list" });
		expect(orchestrateArguments({ operation: "instruct", instruction: "Resume." })).toEqual({
			operation: "instruct",
			instruction: "Resume.",
		});
		expect(
			orchestrateArguments({
				operation: "decisions",
				status: ["open", "reopened"],
				origin: "planner",
			}),
		).toEqual({
			operation: "decisions",
			status: ["open", "reopened"],
			origin: "planner",
		});
		expect(
			orchestrateArguments({
				operation: "answer",
				target: "doc-1",
				decisionId: "card-1",
				revision: 0,
				idempotencyKey: "ans-1",
				optionIds: ["opt-1"],
			}),
		).toEqual({
			operation: "answer",
			target: "doc-1",
			decisionId: "card-1",
			revision: 0,
			idempotencyKey: "ans-1",
			optionIds: ["opt-1"],
		});
		expect(
			orchestrateArguments({
				operation: "build",
				targets: ["doc-1"],
				draftIfNeeded: false,
				requireSettledDecisions: true,
				retry: true,
				rebuild: false,
			}),
		).toEqual({
			operation: "build",
			targets: ["doc-1"],
			draftIfNeeded: false,
			requireSettledDecisions: true,
			retry: true,
			rebuild: false,
		});
		expect(() => orchestrateArguments({ operation: "list", instruction: "Resume." })).toThrow(
			"orchestrate list does not take `instruction`",
		);
		expect(() => orchestrateArguments({ operation: "close" })).toThrow("operation must be one of");
		expect(() => orchestrateArguments({ operation: "instruct" })).toThrow("instruction");
		expect(() => orchestrateArguments({ operation: "instruct", instruction: "Go.", targets: [] }))
			.toThrow("targets");
		expect(() => orchestrateArguments({ operation: "decisions", status: "bogus" })).toThrow(
			"status",
		);
		expect(() => orchestrateArguments({ operation: "answer", decisionId: "c1" })).toThrow(
			"target",
		);
		expect(() => orchestrateArguments({ operation: "build", retry: "yes" })).toThrow("boolean");
	});

	test("read takes one target and the range read_plan takes", () => {
		expect(orchestrateArguments({ operation: "read", target: "doc-1" })).toEqual({
			operation: "read",
			target: "doc-1",
		});
		expect(
			orchestrateArguments({ operation: "read", target: "doc-1", offset: 3, limit: 2, column: 4 }),
		).toEqual({ operation: "read", target: "doc-1", offset: 3, limit: 2, column: 4 });
		expect(() => orchestrateArguments({ operation: "read" })).toThrow("target");
		expect(() => orchestrateArguments({ operation: "read", target: "doc-1", offset: 0 })).toThrow(
			"`offset` must be an integer of at least 1",
		);
		expect(() => orchestrateArguments({ operation: "read", targets: ["doc-1"] })).toThrow(
			"orchestrate read does not take `targets`",
		);
		expect(() => orchestrateArguments({ operation: "list", offset: 1 })).toThrow(
			"orchestrate list does not take `offset`",
		);
	});

	test("open checks every document as create_document does, and needs distinct keys", () => {
		expect(() => orchestrateArguments({ operation: "open", documents: [] })).toThrow(
			"at least one",
		);
		expect(() =>
			orchestrateArguments({
				operation: "open",
				documents: [piece("login-page", "Login"), { title: "x" }],
			})
		).toThrow("documents[1]: idempotencyKey");
		expect(() =>
			orchestrateArguments({
				operation: "open",
				documents: [piece("login-page", "Login"), piece("login-page", "Login again")],
			})
		).toThrow("its own idempotencyKey");
		let many = Array.from({ length: MAX_OPEN + 1 }, (_, n) => piece(`document-${n}`, `D${n}`));
		expect(() => orchestrateArguments({ operation: "open", documents: many })).toThrow("at most");
	});
});

describe("orchestrate", () => {
	test("the documents it opens, instructs and builds act for the person whose request the turn carries, whose AI accounts their turns and builds run on", async () => {
		let context = await fixture();
		let [login] = await context.open(piece("login-page", "Login", "Plan the login page."));
		let built: string[] = [];
		context.deps.startBuild = async input => {
			built.push(input.user.id);
			return { status: "drafting", planRevision: 0 };
		};
		await context.call({ operation: "instruct", instruction: "Resume." });
		await context.call({ operation: "build", targets: [login!.id] });
		// Each child's instruction is the person's own message there, so its turn runs on their
		// accounts, and each build is theirs, so its agent's launch is too.
		expect(context.invocations.map(invocation => invocation.user.id)).toEqual([
			"U_mona",
			"U_mona",
		]);
		expect(built).toEqual(["U_mona"]);
	});

	test("the builds it starts count from before its caller's sign-in was read, on the database's clock", async () => {
		let context = await fixture();
		let [login] = await context.open(piece("login-page", "Login", "Plan the login page."));
		let database = new Date("2026-01-02T03:00:00.000Z");
		let read: string[] = [];
		context.deps.now = async () => {
			read.push("time");
			return database;
		};
		let signedIn = context.deps.login;
		context.deps.login = async (...args) => {
			read.push("sign-in");
			// Its clock moves on while the sign-in is read.
			database = new Date(database.getTime() + 60_000);
			return signedIn(...args);
		};
		context.deps.signOutGeneration = async userId => {
			read.push(`generation of ${userId}`);
			return 4;
		};
		let asked: Array<{ at?: Date; generation?: number }> = [];
		context.deps.startBuild = async input => {
			asked.push({ at: input.asked, generation: input.signOutGeneration });
			return { status: "drafting", planRevision: 0 };
		};
		await context.call({ operation: "build", targets: [login!.id] });
		expect(read).toEqual(["time", "generation of U_mona", "sign-in"]);
		expect(asked).toEqual([{ at: new Date("2026-01-02T03:00:00.000Z"), generation: 4 }]);
	});

	test("open creates each document linked to this one, and a retry makes none twice", async () => {
		let context = await fixture();
		let opened = await context.open(
			piece("login-page", "Login", "Plan the login page."),
			piece("checkout-flow", "Checkout"),
		);
		expect(opened.map(document => document.title)).toEqual(["Login", "Checkout"]);
		for (let document of opened) {
			expect((await context.storage.channels.get(document.id))?.createdFrom).toBe(
				context.source.id,
			);
		}
		expect(context.invocations.map(invocation => invocation.instruction)).toEqual([
			"Plan the login page.",
		]);
		let again = await context.call({
			operation: "open",
			documents: [piece("login-page", "Login")],
		});
		expect(again).toMatchObject({ ok: true, documents: [{ replayed: true, document: opened[0] }] });
		expect(await context.storage.channels.createdFrom(context.source.id, 10)).toHaveLength(2);
		expect(context.indexed.map(item => item.create)).toEqual([false, false]);
	});

	test("open makes each document on the OS it names, Linux by default, fixed from creation, and list says which", async () => {
		let context = await fixture();
		let [linux, windows] = await context.open(
			piece("server-side", "Server"),
			{ ...piece("desktop-app", "Desktop"), os: "windows" },
		);
		expect(await context.storage.channels.get(linux!.id)).toMatchObject({
			needs: ["os:linux"],
			osFixed: true,
		});
		expect(await context.storage.channels.get(windows!.id)).toMatchObject({
			needs: ["os:windows"],
			osFixed: true,
		});
		let listed = await context.call({ operation: "list" });
		if (!listed.ok || listed.operation !== "list") throw new Error("list failed");
		expect(byTitle(listed.documents).map(({ title, os }) => ({ title, os }))).toEqual([
			{ title: "Desktop", os: "windows" },
			{ title: "Server", os: "linux" },
		]);
		// A retry naming another OS is another request: the document made stays as it is.
		let again = await context.call({
			operation: "open",
			documents: [{ ...piece("server-side", "Server"), os: "windows" }],
		});
		expect(again).toMatchObject({
			ok: true,
			documents: [{ ok: false, reason: "idempotency-conflict" }],
		});
		expect(() =>
			orchestrateArguments({
				operation: "open",
				documents: [{ ...piece("mac-desktop", "Mac"), os: "macos" }],
			})
		).toThrow("os must be");
	});

	test("list reports what this document created, with each Planner, open Decisions and build", async () => {
		let context = await fixture();
		let [login, checkout] = await context.open(
			piece("login-page", "Login"),
			piece("checkout-flow", "Checkout"),
		);
		await context.storage.channels.create({
			...context.fields,
			id: crypto.randomUUID(),
			title: "Made by a person",
		});
		context.planners.set(login!.id, "working");
		context.builds.set(checkout!.id, "built");
		let listed = await context.call({ operation: "list" });
		if (!listed.ok || listed.operation !== "list") throw new Error("list failed");
		expect(byTitle(listed.documents)).toEqual([
			{
				id: checkout!.id,
				title: "Checkout",
				url: checkout!.url,
				os: "linux",
				planner: "stopped",
				openDecisions: 0,
				build: "built",
			},
			{
				id: login!.id,
				title: "Login",
				url: login!.url,
				os: "linux",
				planner: "working",
				openDecisions: 0,
				build: "not built",
			},
		]);
		expect(listed).not.toHaveProperty("index");
		expect(context.indexed).toHaveLength(2);
		expect(context.indexed.at(-1)).toMatchObject({ create: false });
	});

	test("list reports each plan's state once it was marked, and only then", async () => {
		let context = await fixture();
		let [login, checkout] = await context.open(
			piece("login-page", "Login"),
			piece("checkout-flow", "Checkout"),
		);
		context.plans.set(login!.id, {
			state: "ready",
			reason: "Spec and tests are in",
			revision: 2,
			changedSince: { readyRevision: 2, currentRevision: 3 },
		});
		let listed = await context.call({ operation: "list" });
		if (!listed.ok || listed.operation !== "list") throw new Error("list failed");
		let [first, second] = byTitle(listed.documents);
		expect(first!.id).toBe(checkout!.id);
		expect(first).not.toHaveProperty("planState");
		expect(second!.planState).toEqual({
			state: "ready",
			reason: "Spec and tests are in",
			revision: 2,
			changedSince: { readyRevision: 2, currentRevision: 3 },
		});
	});

	test("read gives one document this one created as read_plan gives this one, and no other document", async () => {
		let context = await fixture();
		let [login, checkout] = await context.open(
			piece("login-page", "Login"),
			piece("checkout-flow", "Checkout"),
		);
		let stranger = await context.storage.channels.create({
			...context.fields,
			id: crypto.randomUUID(),
			title: "Made by a person",
		});
		let further = await context.storage.channels.create({
			...context.fields,
			id: crypto.randomUUID(),
			title: "Created by Login",
			createdFrom: login!.id,
		});

		let read = await context.call({ operation: "read", target: login!.url });
		expect(read).toMatchObject({
			ok: true,
			operation: "read",
			target: { id: login!.id, title: "Login", url: login!.url },
			document: { id: login!.id, url: "/documents/octo/app/login" },
			revision: 0,
			source: "# Login\n\nOne part of the app.\n",
			blocks: [{ index: 0, type: "heading" }, { index: 1, type: "paragraph" }],
			comments: [],
			questions: [],
		});
		expect(await context.call({ operation: "read", target: login!.id, offset: 3, limit: 1 }))
			.toMatchObject({ ok: true, target: { id: login!.id } });
		expect(await context.call({ operation: "read", target: login!.id, offset: 9 })).toMatchObject({
			ok: false,
			reason: "invalid-range",
			message: expect.stringContaining("outside the document"),
		});

		for (let target of [stranger.id, further.id, context.source.id, crypto.randomUUID()]) {
			expect(await context.call({ operation: "read", target })).toEqual({
				ok: false,
				reason: "target-not-created",
				message: "The target is not one of the documents this one created, or it was archived.",
			});
		}
		await context.storage.channels.archive({
			id: checkout!.id,
			now: NOW,
			lease: context.lease,
		});
		expect(await context.call({ operation: "read", target: checkout!.id })).toMatchObject({
			ok: false,
			reason: "target-not-created",
		});
		expect(context.held).toEqual([login!.id, login!.id, login!.id]);
	});

	test("read refuses a document archived while it waited for its hold", async () => {
		let context = await fixture();
		let [login] = await context.open(piece("login-page", "Login"));
		let hold = context.deps.holdPlan!;
		context.deps.holdPlan = async (id, action) => {
			await context.storage.channels.archive({
				id,
				now: NOW,
				lease: context.lease,
			});
			return hold(id, action);
		};
		expect(await context.call({ operation: "read", target: login!.id })).toMatchObject({
			ok: false,
			reason: "target-not-created",
		});
	});

	test("the model reads `read` in parts that name the document and the call that reads on", async () => {
		let context = await fixture();
		let [login] = await context.open(piece("login-page", "Login"));
		let id = login!.id;
		let read = await context.call({ operation: "read", target: id });
		let model = (input: Record<string, unknown>) =>
			reading(
				readingOutput({
					toolName: "orchestrate",
					input: { operation: "read", target: id, ...input },
					output: JSON.stringify(read),
				})!,
			);

		let first = model({ offset: 1, limit: 2 });
		expect(first.fields).toMatchObject({ document: id, title: "Login", url: login!.url });
		expect(first.source).toBe("# Login\n\n");
		expect(first.next).toEqual({ operation: "read", target: id, offset: 3 });
		let rest = model({ offset: 3 });
		expect(rest.source).toBe("One part of the app.\n");
		expect(rest.next).toBeUndefined();

		let refusal = await context.call({ operation: "read", target: crypto.randomUUID() });
		let listed = await context.call({ operation: "list" });
		for (
			let [input, output] of [[{ operation: "read", target: id }, refusal], [
				{ operation: "list" },
				listed,
			]]
		) {
			expect(readingOutput({ toolName: "orchestrate", input, output: JSON.stringify(output) }))
				.toBeUndefined();
		}
	});

	test("instruct hands every created Planner the instruction as the person's message, sent from this document to interrupt", async () => {
		let context = await fixture({ refuse: { Checkout: "planner-not-attached" } });
		let [login, checkout] = await context.open(
			piece("login-page", "Login"),
			piece("checkout-flow", "Checkout"),
		);
		let result = await context.call({ operation: "instruct", instruction: "Resume your plan." });
		if (!result.ok || result.operation !== "instruct") throw new Error("instruct failed");
		expect(byTitle(result.documents)).toEqual([
			{
				id: checkout!.id,
				title: "Checkout",
				url: checkout!.url,
				started: false,
				reason: "planner-not-attached",
				message: "Its machine is away.",
			},
			{ id: login!.id, title: "Login", url: login!.url, started: true },
		]);
		let invoked = context.invocations.toSorted((left, right) =>
			left.channel.title.localeCompare(right.channel.title)
		);
		expect(invoked).toMatchObject([
			{ channel: { id: checkout!.id }, instruction: "Resume your plan." },
			{ channel: { id: login!.id }, instruction: "Resume your plan.", user: { id: "U_mona" } },
		]);
		expect(invoked.every(invocation => invocation.system === undefined)).toBe(true);
		expect(invoked.map(invocation => invocation.orchestrated?.from)).toEqual([
			"Whole app",
			"Whole app",
		]);
		expect(invoked.map(invocation => invocation.orchestrated?.source)).toEqual([
			context.source.id,
			context.source.id,
		]);
		expect(invoked.every(invocation => typeof invocation.orchestrated?.interrupt === "function"))
			.toBe(true);
	});

	test("a document's first instruction is sent from the document that created it, and interrupts nothing", async () => {
		let context = await fixture();
		await context.open(piece("login-page", "Login", "Draft the login page."));
		expect(context.invocations).toHaveLength(1);
		expect(context.invocations[0]!.orchestrated).toEqual({
			source: context.source.id,
			from: "Whole app",
		});
	});

	test("instruct reaches only the named documents this one created, and names any it did not", async () => {
		let context = await fixture();
		let [login] = await context.open(
			piece("login-page", "Login"),
			piece("checkout-flow", "Checkout"),
		);
		let stranger = await context.storage.channels.create({
			...context.fields,
			id: crypto.randomUUID(),
			title: "Made by a person",
		});
		let result = await context.call({
			operation: "instruct",
			instruction: "Resume.",
			targets: [login!.url, stranger.id],
		});
		expect(result).toMatchObject({
			ok: true,
			documents: [{ id: login!.id, started: true }],
			unknown: [stranger.id],
		});
		expect(context.invocations.map(invocation => invocation.channel.id)).toEqual([login!.id]);
	});

	test("instruct is refused for a person who can't write the repository", async () => {
		let context = await fixture({ push: false });
		await context.storage.channels.create({
			...context.fields,
			id: crypto.randomUUID(),
			title: "Login",
			createdFrom: context.source.id,
		});
		let result = await context.call({ operation: "instruct", instruction: "Resume." });
		expect(result).toMatchObject({ ok: false, reason: "repository-forbidden" });
		expect(context.invocations).toEqual([]);
	});

	test("instruct with nothing created says so", async () => {
		let context = await fixture();
		expect(await context.call({ operation: "instruct", instruction: "Resume." })).toMatchObject({
			ok: false,
			reason: "nothing-created",
		});
	});

	test("index writes the table even before it exists", async () => {
		let context = await fixture();
		await context.open(piece("login-page", "Login"));
		let result = await context.call({ operation: "index" });
		expect(result).toMatchObject({ ok: true, operation: "index", index: { state: "written" } });
		expect(context.indexed.at(-1)).toMatchObject({ create: true, documents: [{ title: "Login" }] });
	});

	test("instruct says which Planners started, which turn it stopped to start, and which wait behind a person or an earlier instruction", async () => {
		let context = await fixture({
			place: {
				Login: { kind: "next", interrupted: true, started: Promise.resolve(true) },
				Search: { kind: "queued", behind: "bo" },
				Cart: { kind: "queued" },
			},
		});
		let [login, checkout, search, cart] = await context.open(
			piece("login-page", "Login"),
			piece("checkout-flow", "Checkout"),
			piece("search-box", "Search"),
			piece("cart-page", "Cart"),
		);
		let result = await context.call({ operation: "instruct", instruction: "Add rate limiting." });
		if (!result.ok || result.operation !== "instruct") throw new Error("instruct failed");
		expect(byTitle(result.documents)).toEqual([
			{
				id: cart!.id,
				title: "Cart",
				url: cart!.url,
				started: false,
				queued: true,
				message:
					"Its Planner finishes an earlier instruction first; this one starts right after it.",
			},
			{ id: checkout!.id, title: "Checkout", url: checkout!.url, started: true },
			{ id: login!.id, title: "Login", url: login!.url, started: true, interrupted: true },
			{
				id: search!.id,
				title: "Search",
				url: search!.url,
				started: false,
				queued: true,
				message: "Its Planner is answering @bo first; the instruction starts right after.",
			},
		]);
		expect(result.next).not.toContain("again once");
		expect(result.next).toContain("None of those needs instructing again.");
	});

	test("instruct says at once that a server on its way out kept the instruction in line for the server that takes over", async () => {
		let context = await fixture({ place: { Login: { kind: "restarting" } } });
		let [login] = await context.open(piece("login-page", "Login"));
		let result = await context.call({ operation: "instruct", instruction: "Add rate limiting." });
		if (!result.ok || result.operation !== "instruct") throw new Error("instruct failed");
		expect(result.documents).toEqual([
			{
				id: login!.id,
				title: "Login",
				url: login!.url,
				started: false,
				queued: true,
				message: "Chopin is restarting. The instruction waits in that document's line, and the "
					+ "server that takes over starts it.",
			},
		]);
		expect(result.next).toContain("Chopin is restarting and the server that takes over starts it");
	});

	test("instruct reports an instruction whose stopped turn has not ended within the wait as pending, kept to start next, and waits for every document at once", async () => {
		let never = new Promise<true>(() => {});
		let context = await fixture({
			place: {
				Login: { kind: "next", interrupted: true, started: never },
				Checkout: { kind: "next", interrupted: false, started: never },
			},
		});
		let [login, checkout] = await context.open(
			piece("login-page", "Login"),
			piece("checkout-flow", "Checkout"),
		);
		let timers = laterTimers(INTERRUPT_MS);
		try {
			let settled = false;
			let call = context.call({ operation: "instruct", instruction: "Add rate limiting." });
			void call.then(() => settled = true);
			while (context.invocations.length < 2) await Bun.sleep(1);
			await Bun.sleep(5);
			await timers.pass(INTERRUPT_MS - 1);
			expect(settled).toBe(false);
			await timers.pass(1);
			let result = await call;
			if (!result.ok || result.operation !== "instruct") throw new Error("instruct failed");
			expect(byTitle(result.documents)).toEqual([
				{
					id: checkout!.id,
					title: "Checkout",
					url: checkout!.url,
					started: false,
					pending: true,
					reason: "interrupt-pending",
					message: "Its Planner is finishing its current work. The instruction is in that "
						+ "document's Chat and starts as soon as that work finishes.",
				},
				{
					id: login!.id,
					title: "Login",
					url: login!.url,
					started: false,
					pending: true,
					reason: "interrupt-pending",
					message: "Its Planner's turn was stopped for the instruction but has not ended yet. "
						+ "The instruction is in that document's Chat and starts as soon as the stopped "
						+ "turn finishes.",
				},
			]);
		} finally {
			timers.restore();
		}
	});

	test("instruct waits for a stopped turn to end before it says the instruction started", async () => {
		let began = Promise.withResolvers<true>();
		let context = await fixture({
			place: { Login: { kind: "next", interrupted: true, started: began.promise } },
		});
		let [login] = await context.open(piece("login-page", "Login"));
		let settled = false;
		let call = context.call({ operation: "instruct", instruction: "Add rate limiting." });
		void call.then(() => settled = true);
		await Bun.sleep(10);
		expect(settled).toBe(false);
		began.resolve(true);
		expect(await call).toMatchObject({
			documents: [{ id: login!.id, started: true, interrupted: true }],
		});
	});

	test("instruct says, by why, when an instruction placed to start next left the line before it began", async () => {
		let said = {
			archived:
				"Its document was archived before the instruction started; its Chat says it was not "
				+ "read.",
			access:
				"Its person can no longer edit that document, so the instruction was not started; its "
				+ "Chat says why.",
			removed: "It was taken out of that document's line before it started.",
			closed: "Its document closed before the instruction started. It is in that document's Chat, "
				+ "unread.",
		} as const;
		for (let [why, message] of Object.entries(said)) {
			let context = await fixture({
				place: {
					Login: {
						kind: "next",
						interrupted: true,
						started: Promise.resolve(why as keyof typeof said),
					},
				},
			});
			let [login] = await context.open(piece("login-page", "Login"));
			expect(await context.call({ operation: "instruct", instruction: "Go." })).toMatchObject({
				documents: [{ id: login!.id, started: false, reason: "planner-unavailable", message }],
			});
		}
	});

	test("instruct says an instruction whose start could not be saved stays in line, not that it was lost", async () => {
		let context = await fixture({
			place: {
				Login: { kind: "next", interrupted: true, started: Promise.resolve("kept" as const) },
			},
		});
		let [login] = await context.open(piece("login-page", "Login"));
		expect(await context.call({ operation: "instruct", instruction: "Go." })).toMatchObject({
			documents: [{
				id: login!.id,
				started: false,
				queued: true,
				message: "Its start could not be saved, so it stays in that document's line, and starts "
					+ "when its Chat opens again.",
			}],
		});
	});

	test("instruct refused for a Chat with too much waiting says so, not that a turn should be stopped", async () => {
		let context = await fixture({ refuse: { Login: "planner-busy" } });
		let [login] = await context.open(piece("login-page", "Login"));
		expect(await context.call({ operation: "instruct", instruction: "Go." })).toMatchObject({
			documents: [{
				id: login!.id,
				started: false,
				reason: "planner-busy",
				message: "Its Planner has too much waiting already to take another instruction now.",
			}],
		});
	});

	test("one instruct reaches a document named twice only once, so it never interrupts the turn it started", async () => {
		let context = await fixture();
		let [login] = await context.open(piece("login-page", "Login"));
		let result = await context.call({
			operation: "instruct",
			instruction: "Go.",
			targets: [login!.id, login!.url],
		});
		expect(result).toMatchObject({ documents: [{ id: login!.id, started: true }] });
		expect(context.invocations).toHaveLength(1);
	});

	test("decisions, answer, and build coordinate created documents and enforce provenance containment", async () => {
		let context = await fixture();
		let [login, checkout] = await context.open(
			piece("login-page", "Login"),
			piece("checkout-flow", "Checkout"),
		);
		let stranger = await context.storage.channels.create({
			...context.fields,
			id: crypto.randomUUID(),
			title: "Unrelated doc",
		});
		let grandchild = await context.storage.channels.create({
			...context.fields,
			id: crypto.randomUUID(),
			title: "Grandchild doc",
			createdFrom: login!.id,
		});

		let answeredCalls: string[] = [];
		let builtCalls: string[] = [];
		context.deps.decisions = async channelId => ({
			decisions: channelId === login!.id
				? [{
					id: "card-login",
					status: "open",
					origin: "planner",
					revision: 0,
					paused: false,
					draftInProgress: false,
					questions: [],
					historyCount: 0,
				}]
				: [],
			decisionCounts: {
				open: channelId === login!.id ? 1 : 0,
				reopened: 0,
				answered: 0,
				discarded: 0,
				cancelled: 0,
				expired: 0,
				total: channelId === login!.id ? 1 : 0,
			},
		});
		context.deps.answerDecision = async input => {
			answeredCalls.push(`${input.channel.id}:${input.decisionId}`);
			return {
				kind: "answered",
				result: {
					status: "answered",
					replayed: false,
					decisionId: input.decisionId,
					committedAt: 1000,
					resolver: input.user.login,
					answers: { q1: "Yes" },
					decision: {
						id: input.decisionId,
						status: "answered",
						origin: "planner",
						revision: 0,
						paused: false,
						draftInProgress: false,
						questions: [],
						historyCount: 0,
					},
				},
			};
		};
		context.deps.startBuild = async input => {
			builtCalls.push(input.channel.id);
			return input.channel.id === login!.id
				? { status: "drafting", planRevision: 0 }
				: { status: "refused", code: "no-workspace", message: "No machine online." };
		};

		// decisions: respects targets and names non-created/grandchild in unknown
		let decs = await context.call({
			operation: "decisions",
			targets: [login!.id, stranger.id, grandchild.id],
			status: "open",
		});
		expect(decs).toMatchObject({
			ok: true,
			operation: "decisions",
			documents: [{
				id: login!.id,
				decisions: [{ id: "card-login" }],
				decisionCounts: { open: 1 },
			}],
			unknown: [stranger.id, grandchild.id],
		});

		// answer: succeeds for direct created doc, refuses stranger and grandchild!
		let answered = await context.call({
			operation: "answer",
			target: login!.url,
			decisionId: "card-login",
			revision: 0,
			idempotencyKey: "k-1",
			optionIds: ["opt-1"],
		});
		expect(answered).toMatchObject({
			ok: true,
			operation: "answer",
			target: { id: login!.id },
			status: "answered",
			decisionId: "card-login",
		});
		expect(answeredCalls).toEqual([`${login!.id}:card-login`]);

		expect(
			await context.call({
				operation: "answer",
				target: stranger.id,
				decisionId: "card-1",
				revision: 0,
				idempotencyKey: "k-2",
				optionIds: ["opt-1"],
			}),
		).toMatchObject({ ok: false, reason: "target-not-created" });
		expect(
			await context.call({
				operation: "answer",
				target: grandchild.id,
				decisionId: "card-1",
				revision: 0,
				idempotencyKey: "k-3",
				optionIds: ["opt-1"],
			}),
		).toMatchObject({ ok: false, reason: "target-not-created" });

		// build: runs on created docs only, reports drafting + refused + unknown
		let built = await context.call({
			operation: "build",
			targets: [login!.id, checkout!.id, grandchild.id],
		});
		if (!built.ok || built.operation !== "build") throw new Error("build failed");
		expect(byTitle(built.documents)).toEqual([
			{
				id: checkout!.id,
				title: "Checkout",
				url: checkout!.url,
				status: "refused",
				reason: "no-workspace",
				message: "No machine online.",
			},
			{
				id: login!.id,
				title: "Login",
				url: login!.url,
				status: "drafting",
				planRevision: 0,
			},
		]);
		expect(built.unknown).toEqual([grandchild.id]);
		expect(builtCalls.sort()).toEqual([login!.id, checkout!.id].sort());

		// A machine whose every slot is taken queues the build and says where it waits.
		let waiting = { id: "build-checkout", state: "queued" } as BuildRequest;
		let holding = { id: "build-login", state: "queued" } as BuildRequest;
		context.deps.startBuild = async input =>
			input.channel.id === checkout!.id
				? { status: "queued", build: waiting, position: 2, machine: "Laptop" }
				: { status: "started", build: holding };
		let lined = await context.call({ operation: "build", targets: [login!.id, checkout!.id] });
		if (!lined.ok || lined.operation !== "build") throw new Error("build failed");
		expect(byTitle(lined.documents)).toEqual([
			{
				id: checkout!.id,
				title: "Checkout",
				url: checkout!.url,
				status: "queued",
				build: waiting,
				position: 2,
				machine: "Laptop",
			},
			{ id: login!.id, title: "Login", url: login!.url, status: "started", build: holding },
		]);
		expect(lined.next).toContain("position");
	});
});

describe("buildState", () => {
	let build = (state: BuildRequest["state"], createdAt: string) =>
		({ state, createdAt }) as BuildRequest;

	test("a running build, a delivered one, then how the last one ended", () => {
		expect(buildState({ builds: [] })).toBe("not built");
		expect(buildState({ builds: [build("failed", "1"), build("running", "2")] })).toBe("building");
		expect(buildState({ builds: [build("failed", "1")], live: { buildId: "b" } })).toBe("built");
		expect(buildState({ builds: [build("stopped", "2"), build("failed", "1")] })).toBe("stopped");
	});
});

function documents(planner: PlannerState): CreatedDocumentState[] {
	return [{
		id: "D1",
		title: "Login | sign in",
		url: "https://chopin.test/documents/octo/app/login",
		os: "linux",
		planner,
		openDecisions: 2,
		build: "not built",
	}];
}

describe("indexBody", () => {
	test("adds a Plan column only once some document's plan was marked", () => {
		let unmarked = documents("idle");
		expect(indexBody(unmarked).split("\n")[0]).toBe(
			"| Document | Planner | Open decisions | Build |",
		);
		let marked: CreatedDocumentState[] = [
			...unmarked,
			{
				...unmarked[0]!,
				id: "D2",
				title: "Checkout",
				planState: { state: "draft", reason: "Writing | the plan files", revision: 4 },
			},
			{
				...unmarked[0]!,
				id: "D3",
				title: "Search",
				planState: {
					state: "ready",
					reason: "In",
					revision: 2,
					changedSince: { readyRevision: 2, currentRevision: 5 },
				},
			},
		];
		let lines = indexBody(marked).split("\n");
		expect(lines[0]).toBe("| Document | Planner | Open decisions | Build | Plan |");
		expect(lines[2]!.endsWith("| not built | - |")).toBe(true);
		expect(lines[3]!.endsWith("| draft: Writing \\| the plan files |")).toBe(true);
		expect(lines[4]!.endsWith("| draft: changed since ready at revision 2 |")).toBe(true);
	});
});

describe("writeIndex", () => {
	test("adds its section once, refreshes only its own table, and leaves the rest alone", async () => {
		let context = await openPlan("# Whole app\n\nWhat the app does.\n");
		let room = documentRoom(context);
		expect(await writeIndex(room, documents("idle"), false)).toEqual({ state: "absent" });
		expect(edit.source(context.plan)).not.toContain(INDEX_HEADING);

		expect(await writeIndex(room, documents("idle"), true)).toEqual({ state: "written" });
		let written = edit.source(context.plan);
		expect(written).toContain("What the app does.");
		expect(written).toContain(`## ${INDEX_HEADING}`);
		expect(written).toContain("[Login \\| sign in](https://chopin.test/documents/octo/app/login)");
		expect(written).toContain("| idle");
		let revision = context.plan.revision;

		expect(await writeIndex(room, documents("idle"), false)).toEqual({ state: "unchanged" });
		expect(context.plan.revision).toBe(revision);

		expect(await writeIndex(room, documents("working"), false)).toEqual({ state: "written" });
		let refreshed = edit.source(context.plan);
		expect(refreshed).toContain("| working");
		expect(refreshed).not.toContain("| idle");
		expect(refreshed.split(INDEX_HEADING)).toHaveLength(2);
		expect(refreshed).toContain("What the app does.");
	});

	test("says when nothing has been created yet", async () => {
		let context = await openPlan("# Whole app\n\nWhat the app does.\n");
		let room = documentRoom(context);
		expect(await writeIndex(room, [], true)).toEqual({ state: "written" });
		expect(edit.source(context.plan)).toContain("No document has been created from this one yet.");
		expect(await writeIndex(room, documents("idle"), false)).toEqual({ state: "written" });
		expect(edit.source(context.plan)).not.toContain("No document has been created");
	});
});
