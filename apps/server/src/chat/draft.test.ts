import { Machines } from "../auth/machines";
import { afterEach, expect, test } from "bun:test";

import { ActiveOwnerBindings } from "../agent/active-owner";
import { Admission } from "../auth/admission";
import { Sessions } from "../auth/session";
import * as Plan from "../plan/service";
import { MemoryStorage } from "../storage/memory/adapter";
import { openPlan } from "../testing/plan";
import { draftInstruction, draftRefusal } from "../tasks/draft";
import { implementationGraphs } from "../tasks/plan-graphs";
import { expectPlain } from "../testing/plain-words";
import * as Chat from "./service";

import type { Server } from "bun";
import type { HostedAuth } from "../auth/routes";
import type { Config } from "../config";
import type { GitHub } from "../github/client";
import type { SocketData } from "../wire";

let cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (let cleanup of cleanups.splice(0)) await cleanup();
});

async function setup() {
	let now = new Date();
	let storage = new MemoryStorage();
	await storage.users.put({ id: "U_ana", login: "ana", avatarUrl: "", now });
	let sessions = new Sessions(storage, false);
	let login = await sessions.issue("U_ana", {
		accessToken: "browser-token",
		accessExpiresIn: 28_800,
		refreshToken: "refresh-token",
		refreshExpiresIn: 86_400,
	});
	let repository = { id: "R_score", owner: "octo-org", name: "score", defaultBranch: "main" };
	let github = {
		repositoryAccess: async () => ({
			...repository,
			permissions: { push: true, pull: true, admin: false },
		}),
	} as unknown as GitHub;
	let authConfig = {
		origin: "http://localhost:8795",
		appSlug: "test",
		clientId: "test",
		encryptionKey: new Uint8Array(32),
	};
	let auth: HostedAuth = {
		config: authConfig,
		github,
		storage,
		sessions,
		clock: () => new Date(),
		admission: new Admission(authConfig, github),
		machines: new Machines(storage, () => new Date(), {}),
	};
	let channel = await storage.channels.create({
		id: crypto.randomUUID(),
		repositoryId: repository.id,
		repositoryOwner: repository.owner,
		repositoryName: repository.name,
		title: "Document",
		createdBy: "U_ana",
		now,
	});
	let lease = (await storage.leases.acquire("writer", "test", 60_000))!;
	let events: Array<{ kind: string; [key: string]: unknown }> = [];
	let server = {
		publish(_topic: string, message: string) {
			events.push(JSON.parse(message));
		},
	} as unknown as Server<SocketData>;
	let plan = await Plan.open(channel.id, {
		storage,
		lease: () => lease,
		fatal: error => {
			throw error;
		},
	}, server);
	let owners = new ActiveOwnerBindings(auth);
	let saved = 0;
	let context: Chat.Room = {
		chat: plan.chat,
		plan,
		room: channel.id,
		server,
		auth,
		repository,
		config: { agent: true } as Config,
		claimantSessionId: login.id,
		activeOwner: () => owners.resolve(channel.id),
		persist: async () => {
			saved++;
			await Plan.persist(plan);
		},
	};
	// Each turn waits for its own release, so a test can hold one open.
	let prompts: string[] = [];
	let releases: Array<() => void> = [];
	let opened: Array<() => void> = [];
	context.openPlannerSession = async () => ({
		ok: true,
		value: {
			async stream(prompt) {
				prompts.push(prompt);
				let release = Promise.withResolvers<void>();
				releases.push(release.resolve);
				opened.splice(0).forEach(resolve => resolve());
				return {
					fullStream: (async function*() {
						await release.promise;
						yield { type: "finish" };
					})(),
				} as never;
			},
			destroy: async () => {},
		},
	});
	let turnOpened = () => {
		let waiting = Promise.withResolvers<void>();
		opened.push(waiting.resolve);
		return waiting.promise;
	};
	cleanups.push(async () => {
		releases.forEach(release => release());
		owners.revokeAll();
		await Plan.close(plan);
	});
	return { context, events, prompts, releases, turnOpened, saves: () => saved, plan };
}

function drafting(events: Array<{ kind: string; [key: string]: unknown }>) {
	return events.filter(event => event.kind === "implementation:drafting")
		.map(event => event.state);
}

test("a task draft runs a Planner turn with no member message and says who asked", async () => {
	let { context, events, prompts, releases, turnOpened } = await setup();
	let started = turnOpened();
	let result = await Chat.draftTasks(context, "ana", 3, "Prepare the tasks.", "@ana asked.");
	expect(result).toMatchObject({
		ok: true,
		existing: false,
		state: "running",
		draft: { planRevision: 3 },
	});
	await started;
	expect(prompts).toEqual(["@ana: Prepare the tasks."]);
	expect(context.chat.entries.map(entry => [entry.author.kind, entry.text])).toEqual([
		["system", "@ana asked."],
	]);
	expect(drafting(events)).toEqual(["running"]);

	// A collaborator joins the live request, even having seen a later revision.
	let again = await Chat.draftTasks(context, "ben", 4, "Prepare the tasks.", "@ben asked.");
	expect(again).toMatchObject({ ok: true, existing: true });
	expect(again.ok && result.ok && again.draft.id).toBe(result.ok && result.draft.id);
	expect(context.chat.entries).toHaveLength(1);

	releases[0]!();
	await context.chat.running;
	expect(drafting(events)).toEqual(["running", "ended"]);
	expect(prompts).toHaveLength(1);
	// Ended, so the same revision may be asked for again.
	let retry = await Chat.draftTasks(context, "ana", 3, "Prepare the tasks.", "@ana asked.");
	expect(retry).toMatchObject({ ok: true, existing: false });
});

test("a task draft whose turn fails tells whoever waits on it what Chat said", async () => {
	let { context } = await setup();
	context.openPlannerSession = async () => ({
		ok: true,
		value: {
			async stream() {
				throw new Error("The model is out of reach.");
			},
			destroy: async () => {},
		},
	});
	let told = Promise.withResolvers<string | undefined>();
	let result = await Chat.draftTasks(
		context,
		"ana",
		3,
		"Prepare the tasks.",
		"@ana asked.",
		failure => told.resolve(failure),
	);
	expect(result).toMatchObject({ ok: true });
	let failure = await told.promise;
	expect(failure).toBeDefined();
	// The same words as the failure line Chat shows.
	expect(context.chat.entries.at(-1)?.text).toBe(failure);
});

test("a task draft whose turn finishes tells whoever waits on it nothing went wrong", async () => {
	let { context, releases, turnOpened } = await setup();
	let started = turnOpened();
	let told = Promise.withResolvers<string | undefined>();
	await Chat.draftTasks(
		context,
		"ana",
		3,
		"Prepare.",
		"@ana asked.",
		failure => told.resolve(failure),
	);
	await started;
	releases[0]!();
	expect(await told.promise).toBeUndefined();
});

test("the server stops a draft turn that hangs, saying why", async () => {
	let { context, events } = await setup();
	// Not while nothing runs.
	expect(Chat.stopDraft(context, "any-draft", "silent")).toBe(false);
	// A turn that never answers, until it is stopped.
	let opened = Promise.withResolvers<void>();
	context.openPlannerSession = async () => ({
		ok: true,
		value: {
			async stream(_prompt, signal) {
				let stopped = new Promise((_resolve, reject) =>
					signal?.addEventListener("abort", () => reject(new Error("aborted")))
				);
				stopped.catch(() => {});
				opened.resolve();
				return {
					fullStream: (async function*() {
						await stopped;
						yield { type: "finish" };
					})(),
				} as never;
			},
			destroy: async () => {},
		},
	});
	let told = Promise.withResolvers<string | undefined>();
	let result = await Chat.draftTasks(
		context,
		"ana",
		3,
		"Prepare.",
		"@ana asked.",
		failure => told.resolve(failure),
	);
	let draftId = result.ok ? result.draft.id : "";
	await opened.promise;
	let cause = "Chopin stopped this draft: it produced nothing for 10 minutes";
	// Another draft's id stops nothing.
	expect(Chat.stopDraft(context, "another-draft", cause)).toBe(false);
	expect(Chat.stopDraft(context, draftId, cause)).toBe(true);
	await context.chat.running;
	expect(drafting(events)).toEqual(["running", "ended"]);
	expect(context.chat.busy).toBe(false);
	await told.promise;
	// Once it has ended, there is nothing more to stop.
	expect(Chat.stopDraft(context, draftId, "silent")).toBe(false);
});

test(
	"a stopped draft ends even when its session never opens or never answers, and the next one starts afresh on the only live session",
	async () => {
		/** The sessions open now, by name: one is ended when its `destroy` is called. */
		let live = new Set<string>();
		let session = (name: string, stream: () => Promise<unknown>, ends = true) => {
			live.add(name);
			return {
				ok: true as const,
				value: {
					stream,
					destroy: () => {
						live.delete(name);
						return ends ? Promise.resolve() : new Promise<void>(() => {});
					},
				} as never,
			};
		};
		let late = Promise.withResolvers<void>();
		/** Ways a session can leave a turn waiting forever, deaf to the turn's stop. */
		let hangs: Record<string, () => Chat.Room["openPlannerSession"]> = {
			"a session that opens only after its turn gave up": () => async () => {
				await late.promise;
				return session("late", () => new Promise(() => {}));
			},
			"a session whose reply never begins": () => async () =>
				session("hung", () => new Promise(() => {})),
			"a session whose reply and whose end never answer": () => async () =>
				session("hung", () => new Promise(() => {}), false),
			"a session whose reply never says anything": () => async () =>
				session("hung", async () => ({
					fullStream: (async function*() {
						await new Promise(() => {});
						yield { type: "finish" };
					})(),
				})),
		};
		for (let [hang, open] of Object.entries(hangs)) {
			live.clear();
			let { context, events, prompts, releases, turnOpened } = await setup();
			let normal = context.openPlannerSession!;
			context.openPlannerSession = open();
			let told: Array<string | undefined> = [];
			let first = await Chat.draftTasks(
				context,
				"ana",
				3,
				"Prepare.",
				"@ana asked.",
				failure => void told.push(failure),
			);
			let draftId = first.ok ? first.draft.id : "";
			await Bun.sleep(20);
			expect({ hang, stopped: Chat.stopDraft(context, draftId, "silent") }).toEqual({
				hang,
				stopped: true,
			});
			await context.chat.running;
			expect({ hang, busy: context.chat.busy, draft: context.chat.draft, told: told.length })
				.toEqual({
					hang,
					busy: false,
					draft: undefined,
					told: 1,
				});
			expect(drafting(events)).toEqual(["running", "ended"]);
			// A session that opens after its turn gave up on it is ended at once, not kept.
			late.resolve();
			await Bun.sleep(20);
			// The next draft is a new one, on the only session open: the stopped one's was ended first.
			let openedBeside: string[] = [];
			context.openPlannerSession = async (...args) => {
				openedBeside = [...live];
				return normal(...args);
			};
			let started = turnOpened();
			let next = await Chat.draftTasks(context, "ana", 3, "Prepare.", "@ana asked.");
			expect(next).toMatchObject({ ok: true, existing: false });
			expect(next.ok && next.draft.id !== draftId).toBe(true);
			await started;
			expect({ hang, openedBeside }).toEqual({ hang, openedBeside: [] });
			expect(prompts.at(-1)).toBe("@ana: Prepare.");
			releases.at(-1)!();
			await context.chat.running;
		}
	},
	20_000,
);

test("a session that opens after its turn stopped takes no one's payer and never becomes the Planner's", async () => {
	let { context, releases, turnOpened } = await setup();
	let normal = context.openPlannerSession!;
	let alice = { userId: "U_alice", handle: "alice" } as never;
	let bea = { userId: "U_bea", handle: "bea" } as never;
	/** Whose payer each opening session read, as its harness would to start its models. */
	let read: Array<[string, unknown, unknown]> = [];
	let late = Promise.withResolvers<void>();
	let ended = false;
	let lateSession = {
		stream: () => new Promise(() => {}),
		destroy: async () => void (ended = true),
	};
	context.openPlannerSession = async (_binding, options) => {
		await late.promise;
		read.push(["late", options.payer?.(), context.chat.payer]);
		return { ok: true, value: lateSession as never };
	};
	context.chat.payer = alice;
	let first = await Chat.draftTasks(context, "ana", 3, "Prepare.", "@ana asked.");
	await Bun.sleep(20);
	expect(Chat.stopDraft(context, first.ok ? first.draft.id : "", "silent")).toBe(true);
	await context.chat.running;
	// The next turn is bea's; only then does the stopped turn's session open.
	context.chat.payer = bea;
	late.resolve();
	await Bun.sleep(20);
	expect(read).toEqual([["late", undefined, bea]]);
	expect(ended).toBe(true);
	expect(context.chat.agent).not.toBe(lateSession as never);
	// A session that opens for a turn still running serves that turn's payer, as before.
	context.openPlannerSession = async (binding, options) => {
		read.push(["next", options.payer?.() === context.chat.payer, true]);
		return normal(binding, options);
	};
	let started = turnOpened();
	await Chat.draftTasks(context, "ana", 3, "Prepare.", "@ana asked.");
	await started;
	expect(read).toEqual([["late", undefined, bea], ["next", true, true]]);
	releases.at(-1)!();
	await context.chat.running;
});

test("a stopped turn's late owner lookup changes nothing of the next turn's open", async () => {
	let { context, prompts, releases, turnOpened } = await setup();
	let resolve = context.activeOwner!;
	let lookup = Promise.withResolvers<void>();
	let first = true;
	context.activeOwner = async () => {
		if (first) {
			first = false;
			await lookup.promise;
		}
		return resolve();
	};
	let stopped = await Chat.draftTasks(context, "ana", 3, "Prepare.", "@ana asked.");
	await Bun.sleep(20);
	expect(Chat.stopDraft(context, stopped.ok ? stopped.draft.id : "", "silent")).toBe(true);
	await context.chat.running;
	// The next draft reaches its session's open; only then does the stopped one's lookup answer.
	let normal = context.openPlannerSession!;
	let opening = Promise.withResolvers<void>();
	let reached = Promise.withResolvers<void>();
	context.openPlannerSession = async (binding, options) => {
		reached.resolve();
		await opening.promise;
		return normal(binding, options);
	};
	let started = turnOpened();
	await Chat.draftTasks(context, "ana", 3, "Prepare.", "@ana asked.");
	await reached.promise;
	lookup.resolve();
	await Bun.sleep(20);
	opening.resolve();
	await started;
	expect(prompts.at(-1)).toBe("@ana: Prepare.");
	expect((await context.auth.storage.channels.readAgent(context.room, new Date()))?.agent?.status)
		.toBe("ready");
	releases.at(-1)!();
	await context.chat.running;
});

test("a stopped turn's session that fails to open late leaves the next turn's ready session as it is", async () => {
	let { context, prompts, releases, turnOpened } = await setup();
	let normal = context.openPlannerSession!;
	let late = Promise.withResolvers<void>();
	context.openPlannerSession = async () => {
		await late.promise;
		throw new Error("The machine went away.");
	};
	let stopped = await Chat.draftTasks(context, "ana", 3, "Prepare.", "@ana asked.");
	await Bun.sleep(20);
	expect(Chat.stopDraft(context, stopped.ok ? stopped.draft.id : "", "silent")).toBe(true);
	await context.chat.running;
	context.openPlannerSession = normal;
	let started = turnOpened();
	await Chat.draftTasks(context, "ana", 3, "Prepare.", "@ana asked.");
	await started;
	expect(prompts.at(-1)).toBe("@ana: Prepare.");
	// Only now does the stopped turn's open fail: the next turn's session stays ready.
	late.resolve();
	await Bun.sleep(20);
	expect((await context.auth.storage.channels.readAgent(context.room, new Date()))?.agent?.status)
		.toBe("ready");
	releases.at(-1)!();
	await context.chat.running;
});

test("a stop meant for a draft that has ended leaves the next draft running", async () => {
	let { context, releases, turnOpened } = await setup();
	let started = turnOpened();
	let first = await Chat.draftTasks(context, "ana", 3, "Prepare.", "@ana asked.");
	await started;
	releases[0]!();
	await context.chat.running;
	let next = turnOpened();
	let second = await Chat.draftTasks(context, "ana", 3, "Prepare.", "@ana asked.");
	await next;
	expect(first.ok && second.ok && first.draft.id !== second.draft.id).toBe(true);
	// The first draft's silence ends only now: its stop reaches nothing.
	expect(Chat.stopDraft(context, first.ok ? first.draft.id : "", "silent")).toBe(false);
	expect(context.chat.turnController?.signal.aborted).toBe(false);
	releases[1]!();
	await context.chat.running;
});

test("the server's draft stop leaves any other turn running", async () => {
	let { context, releases, turnOpened } = await setup();
	let first = turnOpened();
	await Chat.instruct(context, "ana", "Apply the comment.", "Comment accepted.");
	await first;
	expect(Chat.stopDraft(context, "any-draft", "silent")).toBe(false);
	expect(context.chat.turnController?.signal.aborted).toBe(false);
	releases[0]!();
	await context.chat.running;
});

test("a task draft asked while another turn runs is refused, not held, and runs when asked again", async () => {
	let { context, events, prompts, releases, turnOpened } = await setup();
	let first = turnOpened();
	await Chat.instruct(context, "ana", "Apply the comment.", "Comment accepted.");
	await first;
	let refused = await Chat.draftTasks(context, "ana", 4, "Revise the tasks.", "@ana asked.");
	expect(refused).toEqual({
		ok: false,
		reason: "chopin is working on something else. Try again when it has finished.",
	});
	expectPlain(refused.ok ? "" : refused.reason, "a task draft's refusal");
	expect(drafting(events)).toEqual([]);
	expect(context.chat.draft).toBeUndefined();
	expect(context.chat.waiting).toEqual([]);
	// Nothing says who asked: nothing was asked.
	expect(context.chat.entries.map(entry => entry.text)).toEqual(["Comment accepted."]);

	releases[0]!();
	await context.chat.running;
	let second = turnOpened();
	expect(await Chat.draftTasks(context, "ana", 4, "Revise the tasks.", "@ana asked."))
		.toMatchObject({ ok: true, existing: false, state: "running" });
	await second;
	expect(prompts.at(-1)).toBe("@ana: Revise the tasks.");
	expect(drafting(events)).toEqual(["running"]);
	releases[1]!();
	await context.chat.running;
	expect(drafting(events)).toEqual(["running", "ended"]);
	expect(context.chat.busy).toBe(false);
});

test("a task draft is refused without a Planner or when the notice cannot be saved", async () => {
	let { context, prompts } = await setup();
	context.config.agent = false;
	let off = await Chat.draftTasks(context, "ana", 1, "Prepare.", "@ana asked.");
	expect(off).toEqual({ ok: false, reason: "chopin is not running" });
	expectPlain(off.ok ? "" : off.reason, "a task draft's refusal");
	context.config.agent = true;
	context.persist = async () => {
		throw new Error("disk full");
	};
	expect(await Chat.draftTasks(context, "ana", 1, "Prepare.", "@ana asked.")).toMatchObject({
		ok: false,
	});
	expect(context.chat.draft).toBeUndefined();
	expect(context.chat.waiting).toEqual([]);
	expect(prompts).toEqual([]);
});

test("a task draft is refused with the session's reason while no remote Planner is attached, and runs once one is", async () => {
	let { context, events, prompts, releases, saves, turnOpened } = await setup();
	context.plannerNotAttached = async () => ({
		reason: "waiting",
		message: "No Planner is attached.",
	});
	expect(await Chat.draftTasks(context, "ana", 1, "Prepare.", "@ana asked.")).toEqual({
		ok: false,
		reason: "No Planner is attached.",
		code: "planner-not-attached",
		refusal: "waiting",
	});
	expect(context.chat.draft).toBeUndefined();
	expect(context.chat.waiting).toEqual([]);
	expect(drafting(events)).toEqual([]);
	expect(saves()).toBe(0);
	expect(prompts).toEqual([]);

	// Attached: this harness stands in for the attached Planner owning the turn.
	context.plannerNotAttached = undefined;
	let started = turnOpened();
	expect(await Chat.draftTasks(context, "ana", 1, "Prepare.", "@ana asked.")).toMatchObject({
		ok: true,
	});
	await started;
	expect(prompts).toHaveLength(1);
	releases.forEach(release => release());
});

test("a task draft takes the same limit on sends being processed as a Chat message, even with the Planner idle", async () => {
	let { context, prompts } = await setup();
	context.chat.pendingSends = 20;
	let full = await Chat.draftTasks(context, "ana", 1, "Prepare.", "@ana asked.");
	expect(full).toEqual({ ok: false, reason: "chopin is busy. Try again in a moment." });
	expectPlain(full.ok ? "" : full.reason, "a task draft's refusal");
	expect(context.chat.draft).toBeUndefined();
	expect(context.chat.entries).toEqual([]);
	expect(prompts).toEqual([]);
});

test("open decisions neither refuse a draft nor make the Planner wait for them", async () => {
	let { plan } = await openPlan("# Plan\n\nReady enough to build.\n");
	expect(draftInstruction(plan, "ana").text).not.toContain("still open");
	for (let status of ["open", "reopened"] as const) {
		plan.records.set(status, {
			id: status,
			status,
			origin: "planner",
			definition: {
				questions: [{
					id: "question",
					header: "Rollout",
					question: "How should we deploy?",
					multiple: false,
					options: [],
				}],
			},
			history: [],
			optionOrigins: {},
			editors: [],
		});
	}
	expect(draftRefusal(plan)).toBeUndefined();
	for (let build of [false, true]) {
		let { text } = draftInstruction(plan, "ana", build);
		expect(text).toContain("Decisions that are still open do not hold this graph back");
		expect(text).toContain("best judgment");
		expect(text).toContain("never answer or close a decision");
	}
	// Every other blocker still refuses it.
	plan.threads.set("accepted", { id: "accepted", status: "accepted", notes: [] } as never);
	expect(draftRefusal(plan)).toBe("resolve accepted comments awaiting plan changes first");
});

test("the draft instruction comes from the plan and refuses an unsettled one", async () => {
	let { plan } = await openPlan("# Settled\n\nReady to build.\n");
	let prepare = draftInstruction(plan, "ana");
	expect(prepare.text).toContain("Prepare an implementation graph");
	expect(prepare.text).toContain("Do not approve or start implementation.");
	expect(prepare.said).toBe("@ana asked chopin to break the plan into tasks.");
	let built = draftInstruction(plan, "ana", true);
	expect(built.text).toContain("Chopin approves and starts these tasks automatically");
	expect(built.text).toContain("do not describe them as unapproved or unstarted");
	expect(built.text).toContain("do not add a task that prototypes that passage again");
	for (let title of ["“Prototype queued”", "“Prototyping…”", "“Prototype paused”"]) {
		expect(built.text).toContain(title);
	}
	expect(prepare.text).not.toContain("Prototyping");
	expect(built.text).not.toContain("Do not approve or start implementation.");
	expect(built.said).toBe(prepare.said);
	expect(draftRefusal(plan)).toBeUndefined();
	let revised = await implementationGraphs().revise(plan, {
		planRevision: plan.revision,
		graphRevision: 0,
		operations: [{
			op: "add",
			task: {
				id: "first",
				title: "First",
				context: "Tracer",
				goal: "Go",
				acceptance: ["Starts", "Reports"],
				dependsOn: [],
			},
		}],
	});
	expect(revised).toMatchObject({ ok: true });
	expect(plan.graph).toBeDefined();
	let revise = draftInstruction(plan, "ana");
	expect(revise.text).toContain("Revise the implementation graph");
	expect(revise.said).toBe("@ana asked chopin to update the tasks.");
	expect(revise.text).toContain("Do not approve or start implementation.");
	expect(draftInstruction(plan, "ana", true).text)
		.toContain("Chopin approves and starts these tasks automatically");
	plan.builds = [{ state: "running" } as never];
	expect(draftRefusal(plan)).toBe("implementation is already active");
});
