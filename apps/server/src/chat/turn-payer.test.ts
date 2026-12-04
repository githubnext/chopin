/**
 * Whose AI accounts a remote Planner's turns run on, as Chat and the agent connection decide it
 * together: the member's whose message, or whose action, caused each turn, on whoever's machine the
 * Planner runs. Here `member` attached the Planner from their machine and `rival` is another member
 * of the repository, writing from a browser.
 */
import { afterEach, expect, test } from "bun:test";

import { ActiveOwnerBindings } from "../agent/active-owner";
import { AI_ACCOUNT_UNCHECKED } from "../ai/account-check";
import { AiLaunchRefused } from "../ai/launches";
import { NO_PAYER } from "../ai/payer";
import { createPlannerAgent } from "../harness/agents";
import { plannerRunsPerPerson } from "../harness/harnesses";
import { createRemoteAdapter } from "../harness/remote/adapter";
import { attachedLink } from "../harness/remote/registry";
import { openPlannerSession } from "../harness/session";
import * as Plan from "../plan/service";
import { decideReplying } from "../conversation-plan/decisions.test-fixtures";
import { attach, finishTurn, linkAuth, linkServer } from "../testing/agent-link";
import { configured } from "../testing/config";
import { turnModel } from "./model-choice";
import * as Chat from "./service";
import * as Threads from "./threads";

import type { Server } from "bun";
import type { Chat as Wire } from "@chopin/protocol";
import type { AgentClient, AgentHandlers } from "@chopin/agent-link/client";
import type { AiGrants } from "@chopin/agent-link";
import type { HostedAuth } from "../auth/routes";
import type { AgentAi } from "../harness/remote/endpoint";
import type { Socket, SocketData } from "../wire";
import type { ModelChoiceDeps } from "./model-choice";

let cleanups: Array<() => unknown> = [];
afterEach(async () => {
	for (let cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

async function until(condition: () => boolean, withinMs = 4_000) {
	for (let deadline = Date.now() + withinMs; !condition(); await Bun.sleep(5)) {
		if (Date.now() > deadline) throw new Error("timed out waiting for the condition");
	}
}

const REMOTE = { HARNESS: "remote", BACKGROUND_JOBS: "off" };

/** Launches as Chopin hands them out: each numbered, for the person it names, and recorded. */
function launches() {
	let asked: string[] = [];
	let ended: string[] = [];
	/** Each launch's person, by the launch credential its client is handed. */
	let person = new Map<string, string>();
	let refused = new Set<string>();
	let ai: AgentAi = {
		async launch({ userId }) {
			asked.push(userId);
			if (refused.has(userId)) throw new AiLaunchRefused("no-ai-account");
			let n = asked.length;
			person.set(`chopin_launch_${n}`, userId);
			return {
				launchId: `launch-${n}`,
				grants: {
					launch: `chopin_launch_${n}`,
					expiresAt: Date.now() + 60 * 60_000,
					providers: [{
						provider: "github-copilot",
						baseUrl: "https://chopin.test/api/v1/ai/github-copilot",
						placeholder: `chopin_ai_${n}`,
						keyVariable: "COPILOT_GITHUB_TOKEN",
					}],
					withheld: [],
				},
			};
		},
		end: launchId => void ended.push(launchId),
		onChanged: () => () => {},
		person: userId => `person-${userId}`,
	};
	return { ai, asked, ended, person, refused };
}

/**
 * A document's Chat under `HARNESS=remote` with launches per person, as `main.ts` serves it, and
 * `member`'s machine attached as its Planner. Its client keeps each session's grants as a client
 * does, and records, for every turn, whose launch the session held as the turn began.
 */
async function room(
	options: {
		steers?: boolean;
		turnLaunches?: boolean;
		/** A client that takes no launches, running its machine's own models. */
		ownModels?: boolean;
	} = {},
) {
	let { auth, storage, channel, logins } = await linkAuth();
	let made = launches();
	let server = linkServer(auth, 2_000, undefined, 2_000, undefined, undefined, { ai: made.ai });
	cleanups.push(server.stop);
	let lease = (await storage.leases.acquire("writer", "test", 60_000))!;
	let publisher = { publish() {} } as unknown as Server<SocketData>;
	let plan = await Plan.open(channel.id, {
		storage,
		lease: () => lease,
		fatal: error => {
			throw error;
		},
	}, publisher);
	let owners = new ActiveOwnerBindings(auth as unknown as HostedAuth);
	let agent = createPlannerAgent(createRemoteAdapter());
	let context: Chat.Room = {
		decide: decideReplying({ input: { type: "noul", noul: 0 } }),
		chat: plan.chat,
		plan,
		room: channel.id,
		server: publisher,
		auth: auth as unknown as HostedAuth,
		repository: { id: "R_score", owner: "octo-org", name: "score", defaultBranch: "main" },
		config: configured(REMOTE),
		claimantSessionId: logins.get("rival"),
		plannerNotAttached: async () =>
			await server.attachments.confirmed(channel.id)
				? undefined
				: { reason: "no-machine", message: "not attached" },
		// As `main.ts` asks the selected harness.
		steers: () => attachedLink(channel.id)?.steers === true,
		perPerson: () => plannerRunsPerPerson("remote", channel.id),
		plannerRefusal: payer => attachedLink(channel.id)?.refusal(payer),
		activeOwner: () => owners.resolve(channel.id),
		persist: () => Plan.persist(plan),
		openPlannerSession: (binding, opening) =>
			openPlannerSession(binding, opening, {
				githubTools: async () => ({ ok: true, value: {} }),
				createSandbox: async () =>
					({
						defaultWorkingDirectory: "/tmp",
						run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
						destroy: async () => {},
					}) as never,
				registerCredential: () => () => {},
				agent,
			}),
	};
	cleanups.push(async () => {
		owners.revokeAll();
		await Chat.close(plan.chat);
		await Plan.close(plan);
	});

	let grants = new Map<string, AiGrants>();
	/** Whose launch each turn ran on, by its prompt, and the model it was told to run. */
	let ran: Array<{ prompt: string; person: string | undefined; model?: string }> = [];
	let held = new Set<string>();
	let failed = new Set<string>();
	let release = new Map<string, () => void>();
	/** Each message given to a running turn, and whose launch that turn's session held. */
	let steered: Array<{ prompt: string; person: string | undefined }> = [];
	let handlers: AgentHandlers = {
		start(message) {
			if (message.ai) grants.set(message.session, message.ai);
		},
		...(options.ownModels ? {} : {
			ai(message: Parameters<NonNullable<AgentHandlers["ai"]>>[0]) {
				grants.set(message.session, message.ai);
			},
		}),
		async turn(turn) {
			let { session, prompt, model } = turn.message;
			let launch = grants.get(session)?.launch;
			ran.push({ prompt, person: launch && made.person.get(launch), ...(model ? { model } : {}) });
			// The link drops before the client takes the turn in: it never had it.
			if (prompt.endsWith("(lost)")) {
				void client.detach();
				return new Promise<void>(() => {});
			}
			// As a client with `turn-launches` names the model that ran: the one named, else its own.
			turn.emit({ type: "stream-start", modelId: model ?? "github-copilot/gpt-6.1-sol" });
			// A machine that had the prompt, whose model then failed: the first time only, for `(once)`.
			if (prompt.endsWith("(fail)") || prompt.endsWith("(once)") && !failed.has(prompt)) {
				failed.add(prompt);
				turn.end("failed", "The model is overloaded.");
				return;
			}

			if (prompt.endsWith("(hold)")) {
				held.add(prompt);
				await new Promise<void>(resolve => release.set(prompt, resolve));
			}
			let id = crypto.randomUUID();
			turn.emit({ type: "text-start", id });
			turn.emit({ type: "text-delta", id, delta: "Done." });
			turn.emit({ type: "text-end", id });
			finishTurn(turn);
		},
		...(options.steers
			? {
				steer: message => {
					let launch = grants.get(message.session)?.launch;
					steered.push({ prompt: message.prompt, person: launch && made.person.get(launch) });
				},
			}
			: {}),
	};
	let client: AgentClient = await attach(
		server.url,
		channel.id,
		handlers,
		undefined,
		options.turnLaunches === false ? { turnLaunches: false } : {},
	);
	cleanups.push(() => client.detach());

	let socketOf = (userId: string, handle: string) =>
		({
			data: { handle, principalId: userId, sessionId: logins.get(handle) },
			send() {},
		}) as unknown as Socket;
	let sockets = { member: socketOf("U_member", "member"), rival: socketOf("U_rival", "rival") };
	/** Sends as `who`, to the Planner (or the room), in Chat or in the thread of `thread`. */
	let send = (
		who: keyof typeof sockets,
		text: string,
		options: { thread?: string; to?: "planner" | "room"; requestId?: string } = {},
	) => {
		let frame = {
			kind: "chat:send",
			rid: crypto.randomUUID(),
			requestId: options.requestId ?? crypto.randomUUID(),
			to: options.to ?? "planner",
			text,
			ts: 0,
			...(options.thread ? { thread: options.thread } : {}),
		} as never;
		return options.thread
			? Threads.sendMessage(context, sockets[who], frame)
			: Chat.send(context, sockets[who], frame);
	};
	let idle = () => until(() => !context.chat.busy && context.chat.waiting.length === 0);
	let said = () => context.chat.entries.map(entry => entry.text);
	/** Ends the turn held for `(hold)` whose prompt ends with `text`. */
	let releaseHeld = (text: string) => {
		let prompt = [...held].find(value => value.endsWith(text));
		if (!prompt) throw new Error(`no turn holds on ${text}`);
		held.delete(prompt);
		release.get(prompt)!();
	};
	return {
		...made,
		context,
		ran,
		sockets,
		send,
		idle,
		said,
		held,
		release,
		releaseHeld,
		steered,
		storage,
		lease,
		channel,
	};
}

test("a Planner turn @rival starts on @member's machine runs on @rival's launch, and turns alternating between them each run on their sender's own", async () => {
	let r = await room();
	await r.send("rival", "@chopin draft the rollout");
	await r.idle();
	await r.send("member", "@chopin tighten the schedule");
	await r.idle();
	await r.send("rival", "@chopin add the rollback");
	await r.idle();
	expect(r.ran.map(turn => turn.person)).toEqual(["U_rival", "U_member", "U_rival"]);
	expect(r.ran.map(turn => turn.prompt)).toEqual([
		expect.stringContaining("draft the rollout"),
		expect.stringContaining("tighten the schedule"),
		expect.stringContaining("add the rollback"),
	]);
	// Nobody's launch is asked for but a sender's, the machine owner's own included.
	expect(r.asked).toEqual(["U_rival", "U_member", "U_rival"]);
	expect(r.said().filter(text => text === "Done.")).toHaveLength(3);
});

test("a message @rival sends while @member's turn runs waits for a turn of its own on @rival's launch, and is not given to @member's turn", async () => {
	let r = await room({ steers: true });
	await r.send("member", "@chopin plan it (hold)");
	await until(() => r.held.size === 1);
	// The member's own message is given to their turn as before.
	await r.send("member", "@chopin and the budget");
	await until(() => r.steered.length === 1);
	expect(r.steered).toEqual([{ prompt: "@member: and the budget", person: "U_member" }]);
	await r.send("rival", "@chopin and cover the rollback");
	// It waits in line rather than reach the turn that runs on another person's accounts.
	expect(r.context.chat.queue.map(item => item.text)).toEqual(["and cover the rollback"]);
	await Bun.sleep(30);
	expect(r.steered).toHaveLength(1);
	r.releaseHeld("plan it (hold)");
	await r.idle();
	expect(r.ran.map(turn => [turn.person, turn.prompt.includes("rollback")])).toEqual([
		["U_member", false],
		["U_rival", true],
	]);
});

test("a turn of a member with no AI account Chopin can use is refused in their name, and no one else's account runs it", async () => {
	let r = await room();
	await r.send("member", "@chopin draft the rollout");
	await r.idle();
	r.refused.add("U_rival");
	await r.send("rival", "@chopin add the rollback");
	await r.idle();
	expect(r.ran.map(turn => turn.person)).toEqual(["U_member"]);
	let failure = r.context.chat.entries.at(-1)!;
	expect(failure.text).toBe(
		"chopin answers on the AI account of whoever asked, and @rival has none it can use, "
			+ "so it didn't start. @rival can add one in AI accounts, then try again.",
	);
	expect(failure.turnFailure).toMatchObject({ code: "no-ai-account" });
	// The machine owner's launch the session held ended rather than wait for a turn of theirs.
	expect(r.ended).toContain("launch-1");
});

test("each member's turn runs a model of their own accounts, named to the client outright: the document's choice where they offer it, else their own default, and Chat says so", async () => {
	let r = await room();
	let opus = { id: "github-copilot/claude-opus-5.5", name: "Claude Opus 5.5" };
	let sol = { id: "github-copilot/gpt-6.1-sol", name: "GPT-6.1 Sol" };
	// One provider, two plans: the machine's person has both models, the rival only Sol.
	let lists: Record<string, Wire.ModelCatalog> = {
		U_rival: { models: [sol], default: { model: sol.id } },
	};
	let deps: ModelChoiceDeps = {
		catalog: async () => ({ models: [opus, sol], default: { model: opus.id } }),
		holder: () => "U_member",
		accounts: async userId => lists[userId],
		storage: r.storage,
		lease: () => r.lease,
	};
	r.context.modelChoice = payer => turnModel(deps, r.channel.id, payer);
	await r.storage.plannerModelChoices.put(r.lease, {
		channelId: r.channel.id,
		model: opus.id,
		modelName: opus.name,
		userId: "U_member",
		updatedAt: new Date(),
	});
	await r.send("rival", "@chopin draft the rollout");
	await r.idle();
	await r.send("member", "@chopin and the budget");
	await r.idle();
	// The rival's plan gains the model: their next turn runs the document's choice.
	lists.U_rival = { models: [opus, sol], default: { model: sol.id } };
	await r.send("rival", "@chopin and the rollback");
	await r.idle();
	expect(r.ran.map(turn => [turn.person, turn.model])).toEqual([
		["U_rival", sol.id],
		["U_member", opus.id],
		["U_rival", opus.id],
	]);
	expect(r.said().filter(text => text.startsWith("This turn runs"))).toEqual([
		"This turn runs GPT-6.1 Sol, the default of @rival's AI accounts: they don't offer Claude Opus 5.5.",
	]);
});

test("a member's turn whose own models can't be listed in time, with no model chosen in the document, is refused in their name, and no turn is sent without a model of theirs", async () => {
	let r = await room();
	let sol = { id: "github-copilot/gpt-6.1-sol", name: "GPT-6.1 Sol" };
	let lists: Record<string, Wire.ModelCatalog | undefined> = {};
	let deps: ModelChoiceDeps = {
		catalog: async () => ({ models: [sol], default: { model: sol.id } }),
		holder: () => "U_member",
		accounts: async userId => lists[userId],
		storage: r.storage,
		lease: () => r.lease,
	};
	r.context.modelChoice = payer => turnModel(deps, r.channel.id, payer);
	await r.send("rival", "@chopin draft the rollout");
	await r.idle();
	expect(r.ran).toEqual([]);
	expect(r.said().at(-1)).toBe(
		"chopin couldn't read the models of @rival's AI accounts in time, so this turn didn't start. "
			+ "Try again in a moment.",
	);
	// Once they can be read, the turn runs their own default, named outright.
	lists.U_rival = { models: [sol], default: { model: sol.id } };
	await r.send("rival", "@chopin draft the rollout");
	await r.idle();
	expect(r.ran.map(turn => [turn.person, turn.model])).toEqual([["U_rival", sol.id]]);
});

test("a turn of a member with no AI account, set off with no message of theirs, is refused in their name before anything is opened or taken for it", async () => {
	let r = await room();
	let sol = { id: "github-copilot/gpt-6.1-sol", name: "GPT-6.1 Sol" };
	let deps: ModelChoiceDeps = {
		catalog: async () => ({ models: [sol], default: { model: sol.id } }),
		holder: () => "U_member",
		// The rival has no AI account, so no list of theirs can be read.
		accounts: async userId => userId === "U_rival" ? undefined : { models: [sol] },
		storage: r.storage,
		lease: () => r.lease,
	};
	r.context.modelChoice = payer => turnModel(deps, r.channel.id, payer);
	r.context.aiAccount = async userId =>
		userId === "U_rival"
			? { message: "no account", code: "no-ai-account" as const }
			: undefined;
	r.refused.add("U_rival");
	await r.send("member", "@chopin draft the rollout");
	await r.idle();
	expect(r.ran.map(turn => turn.person)).toEqual(["U_member"]);
	// What the room said since waits for the next turn that runs.
	r.context.chat.backscroll.push({ handle: "member", text: "Keep the budget in mind" });
	// Their saved Decision answer sets off a turn of theirs, as no message of theirs is checked.
	await Chat.instruct(r.context, "chopin", "Apply the answer.", "Applying the answer", {
		payer: { userId: "U_rival", handle: "rival" },
	});
	await r.idle();
	let failure = r.context.chat.entries.at(-1)!;
	expect(failure.text).toBe(
		"chopin answers on the AI account of whoever asked, and @rival has none it can use, so it "
			+ "didn't start. @rival can add one in AI accounts, then try again.",
	);
	expect(failure.turnFailure).toMatchObject({ code: "no-ai-account" });
	// No launch was asked for them, and nothing the room said was spent on a turn that never ran.
	expect(r.asked).not.toContain("U_rival");
	expect(r.context.chat.backscroll.map(said => said.text)).toEqual(["Keep the budget in mind"]);
	expect(r.ran).toHaveLength(1);
});

test("a member whose AI accounts couldn't be checked, whose models can't be listed, has a turn of theirs refused saying the check couldn't finish, never that they have none", async () => {
	let r = await room();
	let sol = { id: "github-copilot/gpt-6.1-sol", name: "GPT-6.1 Sol" };
	let deps: ModelChoiceDeps = {
		catalog: async () => ({ models: [sol], default: { model: sol.id } }),
		holder: () => "U_member",
		accounts: async () => undefined,
		storage: r.storage,
		lease: () => r.lease,
	};
	r.context.modelChoice = payer => turnModel(deps, r.channel.id, payer);
	// Copilot couldn't be asked about their access, and they hold no key. Their saved Decision
	// answer sets off a turn of theirs, as no message of theirs is checked.
	r.context.aiAccount = async () => ({ message: AI_ACCOUNT_UNCHECKED, code: "no-ai-account" });
	await Chat.instruct(r.context, "chopin", "Apply the answer.", "Applying the answer", {
		payer: { userId: "U_rival", handle: "rival" },
	});
	await r.idle();
	let failure = r.context.chat.entries.at(-1)!;
	expect(failure.text).toBe(
		"chopin couldn't finish checking @rival's AI accounts, so it didn't start. Try again in a "
			+ "moment.",
	);
	expect(failure.turnFailure).toMatchObject({ code: "no-ai-account" });
	expect(r.ran).toEqual([]);
});

test("what the room said is kept for the next turn when a member's turn is refused at their launch, after it was drawn into the prompt", async () => {
	let r = await room();
	let sol = { id: "github-copilot/gpt-6.1-sol", name: "GPT-6.1 Sol" };
	let deps: ModelChoiceDeps = {
		catalog: async () => ({ models: [sol], default: { model: sol.id } }),
		holder: () => "U_member",
		accounts: async () => ({ models: [sol] }),
		storage: r.storage,
		lease: () => r.lease,
	};
	r.context.modelChoice = payer => turnModel(deps, r.channel.id, payer);
	await r.send("member", "@chopin draft the rollout");
	await r.idle();
	r.context.chat.backscroll.push({ handle: "member", text: "Keep the budget in mind" });
	// Their list still reads, but their accounts were removed: Chopin refuses their launch.
	r.refused.add("U_rival");
	await r.send("rival", "@chopin and the rollback");
	await r.idle();
	expect(r.context.chat.entries.at(-1)?.turnFailure).toMatchObject({ code: "no-ai-account" });
	expect(r.context.chat.backscroll.map(said => said.text)).toEqual(["Keep the budget in mind"]);
	// The next turn that runs reads it.
	await r.send("member", "@chopin and the budget");
	await r.idle();
	expect(r.ran.at(-1)?.prompt).toContain("Keep the budget in mind");
});

/**
 * The model choice as `main.ts` reads it: the machine's person's list for them, every other
 * member's own (here the rival's can't be listed).
 */
function ownLists(r: Awaited<ReturnType<typeof room>>) {
	let sol = { id: "github-copilot/gpt-6.1-sol", name: "GPT-6.1 Sol" };
	let deps: ModelChoiceDeps = {
		catalog: async () => ({ models: [sol], default: { model: sol.id } }),
		holder: channelId => {
			let link = attachedLink(channelId);
			return link?.perPerson ? link.account : undefined;
		},
		accounts: async userId => userId === "U_rival" ? undefined : { models: [sol] },
		storage: r.storage,
		lease: () => r.lease,
	};
	r.context.modelChoice = payer => turnModel(deps, r.channel.id, payer);
}

test("a turn the machine was sent, which then fails, gives nothing back: the machine had what the room said", async () => {
	let r = await room();
	await r.send("member", "@chopin draft the rollout");
	await r.idle();
	r.context.chat.backscroll.push({ handle: "rival", text: "Keep the budget in mind" });
	await r.send("member", "@chopin and the rollback (fail)");
	await r.idle();
	expect(r.context.chat.entries.at(-1)?.turnFailure).toBeDefined();
	expect(r.ran.at(-1)?.prompt).toContain("Keep the budget in mind");
	expect(r.context.chat.backscroll).toEqual([]);
});

test("a turn whose link drops before the machine took it in gives back what the room said: the socket taking it is not the machine having it", async () => {
	let r = await room();
	await r.send("member", "@chopin draft the rollout");
	await r.idle();
	r.context.chat.backscroll.push({ handle: "rival", text: "Keep the budget in mind" });
	await r.send("member", "@chopin and the rollback (lost)");
	await r.idle();
	expect(r.context.chat.entries.at(-1)?.turnFailure).toBeDefined();
	expect(r.ran.at(-1)?.prompt).toContain("Keep the budget in mind");
	expect(r.context.chat.backscroll.map(said => said.text)).toEqual(["Keep the budget in mind"]);
});

test("a Retry is given again, once, what the room said that its failed attempt took, on the session it rewinds", async () => {
	let r = await room();
	await r.send("member", "@chopin draft the rollout");
	await r.idle();
	r.context.chat.backscroll.push({ handle: "rival", text: "Keep the budget in mind" });
	let requestId = crypto.randomUUID();
	await r.send("member", "@chopin and the rollback (once)", { requestId });
	await r.idle();
	expect(r.context.chat.entries.at(-1)?.turnFailure).toBeDefined();
	expect(r.context.chat.backscroll).toEqual([]);
	let attempts = r.ran.length;
	await Chat.retry(r.context, r.sockets.member, {
		kind: "chat:retry",
		rid: crypto.randomUUID(),
		ts: 0,
		message: requestId,
	} as never);
	await r.idle();
	expect(r.ran).toHaveLength(attempts + 1);
	let retried = r.ran.at(-1)!.prompt;
	expect(retried.match(/Keep the budget in mind/g)).toHaveLength(1);
	expect(r.context.chat.entries.at(-1)?.turnFailure).toBeUndefined();
	// Another message's turn takes only what was said since.
	r.context.chat.backscroll.push({ handle: "rival", text: "And the rollback window" });
	await r.send("member", "@chopin and the timeline");
	await r.idle();
	expect(r.ran.at(-1)!.prompt).not.toContain("Keep the budget in mind");
	expect(r.ran.at(-1)!.prompt).toContain("And the rollback window");
});

test("on a machine whose Planner predates per-turn launches, another member's turn is refused in their name and never runs on the owner's account", async () => {
	let r = await room({ turnLaunches: false });
	ownLists(r);
	await r.send("rival", "@chopin draft the rollout");
	await r.idle();
	expect(r.ran).toEqual([]);
	expect(r.asked).toEqual([]);
	expect(r.said().at(-1)).toBe(
		"@rival, this machine's Planner needs an update to run your turn on your own account, so it "
			+ "didn't start. Its owner can update it, or you can run it on your own machine.",
	);
	await r.send("member", "@chopin draft the rollout");
	await r.idle();
	expect(r.ran.map(turn => turn.person)).toEqual(["U_member"]);
});

test("on a Chopin that hands out launches, a machine whose Planner runs its own models serves only its owner's turns, and gives no one else's message to them", async () => {
	let r = await room({ ownModels: true, steers: true });
	ownLists(r);
	await r.send("rival", "@chopin draft the rollout");
	await r.idle();
	expect(r.ran).toEqual([]);
	expect(r.said().at(-1)).toBe(
		"@rival, this machine's Planner needs an update to run your turn on your own account, so it "
			+ "didn't start. Its owner can update it, or you can run it on your own machine.",
	);
	await r.send("member", "@chopin plan it (hold)");
	await until(() => r.held.size === 1);
	await r.send("rival", "@chopin and cover the rollback");
	await Bun.sleep(30);
	expect(r.steered).toEqual([]);
	r.releaseHeld("plan it (hold)");
	await r.idle();
	expect(r.ran.map(turn => turn.prompt.endsWith("plan it (hold)"))).toEqual([true]);
	expect(r.asked).toEqual([]);
});

test("a turn nobody caused runs no model and Chat says so, while one an instruction names its payer for runs on theirs", async () => {
	let r = await room();
	await Chat.instruct(r.context, "chopin", "Check the plan.", "Checking the plan");
	await r.idle();
	expect(r.ran).toEqual([]);
	expect(r.asked).toEqual([]);
	expect(r.said().at(-1)).toBe(NO_PAYER);
	// A build's handoff names its starter by id alone, as its Chat line names them.
	await Chat.instruct(r.context, "chopin", "Look into the build.", "Looking into the build", {
		payerId: "U_rival",
	});
	await r.idle();
	expect(r.ran.map(turn => turn.person)).toEqual(["U_rival"]);
});

test("in a thread, @rival's message while @member's turn there runs waits for a turn of its own on @rival's launch, and is not given to @member's turn", async () => {
	let r = await room({ steers: true });
	let root = crypto.randomUUID();
	await r.send("member", "Thread root", { to: "room", requestId: root });
	await r.send("member", "@chopin draft the thread (hold)", { thread: root });
	await until(() => r.held.size === 1);
	await r.send("rival", "@chopin and cover the rollback", { thread: root });
	await Bun.sleep(50);
	expect(r.steered).toEqual([]);
	r.releaseHeld("draft the thread (hold)");
	let thread = () => r.context.chat.childChats?.get(root);
	await until(() => r.ran.length === 2 && !thread()?.busy && !thread()?.waiting.length);
	expect(r.ran.map(turn => [turn.person, turn.prompt.endsWith("and cover the rollback")])).toEqual([
		["U_member", false],
		["U_rival", true],
	]);
});

test("a message checked against its sender's own running turn is never given to another person's turn that started while it was saved", async () => {
	let r = await room({ steers: true });
	await r.send("member", "@chopin first turn (hold)");
	await until(() => r.held.size === 1);
	// A turn @rival set off waits behind it, as a saved answer or a build's handoff would.
	await Chat.instruct(r.context, "chopin", "Rival's work (hold)", "", {
		payer: { userId: "U_rival", handle: "rival" },
	});
	expect(r.context.chat.waiting).toHaveLength(1);
	// @member's next message is checked against their own turn, then saved slowly.
	let saving = Promise.withResolvers<void>();
	let saved = Promise.withResolvers<void>();
	let persist = r.context.persist;
	let gated = true;
	r.context.persist = async chat => {
		if (gated) {
			gated = false;
			saving.resolve();
			await saved.promise;
		}
		await persist(chat);
	};
	let sent = r.send("member", "@chopin and the budget");
	await saving.promise;
	// Meanwhile @member's turn ends and @rival's starts.
	r.releaseHeld("first turn (hold)");
	await until(() => r.ran.length === 2 && r.context.chat.payer?.userId === "U_rival");
	saved.resolve();
	await sent;
	await Bun.sleep(50);
	// It reaches no turn of @rival's: it waits for one of its own, on @member's launch.
	expect(r.steered).toEqual([]);
	r.releaseHeld("Rival's work (hold)");
	await until(() => r.ran.length === 3);
	await r.idle();
	expect(r.ran.map(turn => turn.person)).toEqual(["U_member", "U_rival", "U_member"]);
	expect(r.ran[2]!.prompt.endsWith("and the budget")).toBe(true);
});

test("a thread takes its document's word on whose accounts turns run: where they don't run on each person's, anyone's message there reaches the running turn", async () => {
	let r = await room({ steers: true });
	// As a Planner whose turns don't run on the accounts of whoever caused them says.
	r.context.perPerson = () => false;
	let root = crypto.randomUUID();
	await r.send("member", "Thread root", { to: "room", requestId: root });
	await r.send("member", "@chopin draft the thread (hold)", { thread: root });
	await until(() => r.held.size === 1);
	await r.send("rival", "@chopin and cover the rollback", { thread: root });
	await until(() => r.steered.length === 1);
	expect(r.steered[0]!.prompt).toBe("@rival: and cover the rollback");
	r.releaseHeld("draft the thread (hold)");
	await until(() => !r.context.chat.childChats?.get(root)?.busy);
});
