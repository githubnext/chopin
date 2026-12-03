/**
 * A turn refused for its person's AI accounts on a session Chat keeps open (a Decision it asked
 * waits), as a saved answer or another person's instruction sets one off: it is refused in their
 * name, for what is actually wrong, and nothing the room said is spent on it.
 */
import { afterEach, expect, test } from "bun:test";

import { ActiveOwnerBindings } from "../agent/active-owner";
import { AiLaunchRefused } from "../ai/launches";
import { decideReplying } from "../conversation-plan/decisions.test-fixtures";
import { createPlannerAgent } from "../harness/agents";
import { createRemoteAdapter } from "../harness/remote/adapter";
import { openPlannerSession } from "../harness/session";
import * as Plan from "../plan/service";
import { attach, finishTurn, linkAuth, linkServer } from "../testing/agent-link";
import { configured } from "../testing/config";
import { turnModel } from "./model-choice";
import * as Chat from "./service";

import type { Server } from "bun";
import type { Chat as Wire } from "@chopin/protocol";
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
		if (Date.now() > deadline) throw new Error("timed out waiting for condition");
	}
}

const SOL = { id: "github-copilot/gpt-6.1-sol", name: "GPT-6.1 Sol" };

/**
 * A document whose Planner, on member's machine, asks a Decision in its first turn, so Chat keeps
 * that session open. The rival has no AI account; `lists` says whose models can be listed.
 */
async function retained(lists: Record<string, Wire.ModelCatalog | undefined>, chosen?: string) {
	let { auth, storage, channel, logins } = await linkAuth();
	let asked: string[] = [];
	let ai: AgentAi = {
		async launch({ userId }) {
			asked.push(userId);
			if (userId === "U_rival") throw new AiLaunchRefused("no-ai-account");
			let n = asked.length;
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
		end: () => {},
		onChanged: () => () => {},
		person: id => `person-${id}`,
	};
	let server = linkServer(auth, 2_000, undefined, 2_000, undefined, undefined, { ai });
	cleanups.push(server.stop);
	let asking = Promise.withResolvers<void>();
	let prompts: string[] = [];
	let client: Awaited<ReturnType<typeof attach>> = await attach(server.url, channel.id, {
		start() {},
		ai() {},
		async turn(turn) {
			prompts.push(turn.message.prompt);
			// Asks a Decision, so Chat keeps this session for its answer.
			void client.ask(turn.message.session, {
				method: "confirm",
				title: "Proceed",
				message: "Go?",
			});
			asking.resolve();
			await Bun.sleep(20);
			let id = crypto.randomUUID();
			turn.emit({ type: "text-start", id });
			turn.emit({ type: "text-delta", id, delta: "Asked a decision." });
			turn.emit({ type: "text-end", id });
			finishTurn(turn);
		},
	});
	cleanups.push(() => client.detach());
	let lease = (await storage.leases.acquire("writer", "test", 60_000))!;
	let publisher = { publish() {} } as unknown as Server<SocketData>;
	let plan = await Plan.open(channel.id, {
		storage,
		lease: () => lease,
		fatal: error => {
			throw error;
		},
	}, publisher);
	let bindings = new ActiveOwnerBindings(auth as unknown as HostedAuth);
	if (chosen) {
		await storage.plannerModelChoices.put(lease, {
			channelId: channel.id,
			model: chosen,
			userId: "U_member",
			updatedAt: new Date(),
		});
	}
	let deps: ModelChoiceDeps = {
		catalog: async () => ({ models: [SOL], default: { model: SOL.id } }),
		holder: () => "U_member",
		accounts: async userId => lists[userId],
		storage,
		lease: () => lease,
	};
	let context: Chat.Room = {
		chat: plan.chat,
		plan,
		room: channel.id,
		server: publisher,
		config: configured({ HARNESS: "remote", AGENT: "on", BACKGROUND_JOBS: "off" }),
		auth: auth as unknown as HostedAuth,
		repository: {
			id: channel.repositoryId,
			owner: "octo-org",
			name: "score",
			defaultBranch: "main",
		},
		claimantSessionId: logins.get("member"),
		decide: decideReplying({ input: { type: "noul", noul: 0 } }),
		persist: () => Plan.persist(plan),
		activeOwner: () => bindings.resolve(channel.id),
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
				agent: createPlannerAgent(createRemoteAdapter()),
			}),
		perPerson: () => true,
		modelChoice: payer => turnModel(deps, channel.id, payer),
		aiAccount: async userId =>
			userId === "U_rival" ? { message: "none", code: "no-ai-account" as const } : undefined,
	};
	cleanups.push(async () => {
		await plan.chat.retained?.release({ withdraw: true });
		bindings.revokeAll();
		await Chat.close(plan.chat);
		await Plan.close(plan);
	});
	let member = {
		data: { handle: "member", principalId: "U_member" },
		send() {},
	} as unknown as Socket;
	await Chat.send(context, member, {
		kind: "chat:send",
		rid: "first",
		requestId: crypto.randomUUID(),
		text: "@chopin plan it",
		to: "planner",
		ts: 0,
	} as never);
	await asking.promise;
	await until(() => !plan.chat.busy);
	expect(plan.chat.retained).toBeDefined();
	return { context, plan, asked, prompts };
}

const NONE =
	"chopin answers on the AI account of whoever asked, and @rival has none it can use, so "
	+ "it didn't start. @rival can add one in AI accounts, then try again.";

test("a member with no AI account whose turn names no model is told so, not to try again, and nothing is opened or spent for it", async () => {
	let r = await retained({ U_member: { models: [SOL] } });
	r.plan.chat.backscroll.push({ handle: "member", text: "Keep the budget in mind" });
	await Chat.instruct(r.context, "chopin", "Apply the answer.", "Applying the answer", {
		payer: { userId: "U_rival", handle: "rival" },
	});
	await until(() => !r.plan.chat.busy);
	let failure = r.plan.chat.entries.at(-1)!;
	expect(failure.text).toBe(NONE);
	expect(failure.turnFailure).toMatchObject({ code: "no-ai-account" });
	expect(r.asked).toEqual(["U_member"]);
	expect(r.plan.chat.backscroll.map(said => said.text)).toEqual(["Keep the budget in mind"]);
});

test("a member whose launch is refused on the session Chat keeps, after their turn took what the room said, gives it back for the next turn", async () => {
	// The document names a model the rival's list (still read) offers: their launch is what refuses.
	let r = await retained({ U_member: { models: [SOL] }, U_rival: { models: [SOL] } }, SOL.id);
	r.plan.chat.backscroll.push({ handle: "member", text: "Keep the budget in mind" });
	await Chat.instruct(r.context, "chopin", "Apply the answer.", "Applying the answer", {
		payer: { userId: "U_rival", handle: "rival" },
	});
	await until(() => !r.plan.chat.busy);
	expect(r.asked).toContain("U_rival");
	expect(r.plan.chat.entries.at(-1)?.turnFailure).toMatchObject({ code: "no-ai-account" });
	expect(r.plan.chat.backscroll.map(said => said.text)).toEqual(["Keep the budget in mind"]);
	expect(r.prompts).toHaveLength(1);
});
