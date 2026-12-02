/**
 * Whose AI accounts a remote Planner's turns run on, as Chat and the agent connection decide it
 * together: the member's whose message, or whose action, caused each turn, on whoever's machine the
 * Planner runs. Here `member` attached the Planner from their machine and `rival` is another member
 * of the repository, writing from a browser.
 */
import { afterEach, expect, test } from "bun:test";

import { ActiveOwnerBindings } from "../agent/active-owner";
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
import * as Chat from "./service";

import type { Server } from "bun";
import type { AgentClient, AgentHandlers } from "@chopin/agent-link/client";
import type { AiGrants } from "@chopin/agent-link";
import type { HostedAuth } from "../auth/routes";
import type { AgentAi } from "../harness/remote/endpoint";
import type { Socket, SocketData } from "../wire";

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
	let offers = new Map<string, Set<string>>();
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
		offers: async (userId, model) => offers.get(userId)?.has(model),
	};
	return { ai, asked, ended, person, refused, offers };
}

/**
 * A document's Chat under `HARNESS=remote` with launches per person, as `main.ts` serves it, and
 * `member`'s machine attached as its Planner. Its client keeps each session's grants as a client
 * does, and records, for every turn, whose launch the session held as the turn began.
 */
async function room(options: { steers?: boolean } = {}) {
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
			await server.attachments.confirmed(channel.id) ? undefined : "not attached",
		// As `main.ts` asks the selected harness.
		steers: () => attachedLink(channel.id)?.steers === true,
		perPerson: () => plannerRunsPerPerson("remote", channel.id),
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
	/** Whose launch each turn ran on, by its prompt. */
	let ran: Array<{ prompt: string; person: string | undefined }> = [];
	let held = new Set<string>();
	let release = new Map<string, () => void>();
	let steered: string[] = [];
	let handlers: AgentHandlers = {
		start(message) {
			if (message.ai) grants.set(message.session, message.ai);
		},
		ai(message) {
			grants.set(message.session, message.ai);
		},
		async turn(turn) {
			let { session, prompt } = turn.message;
			let launch = grants.get(session)?.launch;
			ran.push({ prompt, person: launch && made.person.get(launch) });
			turn.emit({ type: "stream-start", modelId: "scripted" });
			if (prompt.endsWith("hold on, then plan")) {
				held.add(prompt);
				await new Promise<void>(resolve => release.set(prompt, resolve));
			}
			let id = crypto.randomUUID();
			turn.emit({ type: "text-start", id });
			turn.emit({ type: "text-delta", id, delta: "Done." });
			turn.emit({ type: "text-end", id });
			finishTurn(turn);
		},
		...(options.steers ? { steer: message => void steered.push(message.prompt) } : {}),
	};
	let client: AgentClient = await attach(server.url, channel.id, handlers);
	cleanups.push(() => client.detach());

	let socketOf = (userId: string, handle: string) =>
		({
			data: { handle, principalId: userId, sessionId: logins.get(handle) },
			send() {},
		}) as unknown as Socket;
	let sockets = { member: socketOf("U_member", "member"), rival: socketOf("U_rival", "rival") };
	let send = (who: keyof typeof sockets, text: string) =>
		Chat.send(context, sockets[who], {
			kind: "chat:send",
			rid: crypto.randomUUID(),
			requestId: crypto.randomUUID(),
			to: "planner",
			text,
			ts: 0,
		} as never);
	let idle = () => until(() => !context.chat.busy && context.chat.waiting.length === 0);
	let said = () => context.chat.entries.map(entry => entry.text);
	return { ...made, context, ran, send, idle, said, held, release, steered };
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
	await r.send("member", "@chopin hold on, then plan");
	await until(() => r.held.size === 1);
	// The member's own message is given to their turn as before.
	await r.send("member", "@chopin and the budget");
	await until(() => r.steered.length === 1);
	expect(r.steered).toEqual(["@member: and the budget"]);
	await r.send("rival", "@chopin and cover the rollback");
	// It waits in line rather than reach the turn that runs on another person's accounts.
	expect(r.context.chat.queue.map(item => item.text)).toEqual(["and cover the rollback"]);
	await Bun.sleep(30);
	expect(r.steered).toHaveLength(1);
	r.release.get([...r.held][0]!)!();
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

test("a turn whose model the sender's AI accounts don't offer is refused with words pointing to AI accounts, while the machine owner's runs it", async () => {
	let r = await room();
	r.offers.set("U_member", new Set(["github-copilot/claude-opus-5.5"]));
	r.offers.set("U_rival", new Set(["github-copilot/gpt-6.1-sol"]));
	r.context.modelChoice = async () => ({ model: "github-copilot/claude-opus-5.5" });
	await r.send("rival", "@chopin draft the rollout");
	await r.idle();
	expect(r.ran).toEqual([]);
	let failure = r.context.chat.entries.at(-1)!;
	expect(failure.text).toBe(
		"chopin answers on the AI account of whoever asked, and @rival's accounts don't offer "
			+ "github-copilot/claude-opus-5.5, so it didn't start. Choose another model, or @rival can "
			+ "connect an account that offers it in AI accounts.",
	);
	expect(failure.turnFailure).toMatchObject({ code: "no-ai-account" });
	await r.send("member", "@chopin draft the rollout");
	await r.idle();
	expect(r.ran.map(turn => turn.person)).toEqual(["U_member"]);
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
