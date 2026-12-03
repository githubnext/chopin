/**
 * Under `HARNESS=copilot-sdk` a Planner turn runs on the GitHub token, and so the Copilot, of the
 * person who caused it, never the document's Planner owner's.
 */
import { expect, test } from "bun:test";

import { NO_PAYER } from "../ai/payer";
import { copilotCatalog } from "../harness/catalog";
import { DEFAULT_COPILOT_MODEL } from "../harness/copilot-sdk/model";
import { turnModel } from "./model-choice";
import * as Chat from "./service";
import * as Threads from "./threads";
import { harness, installJobCleanup, member, until } from "./job.test-fixtures";

import type { Chat as Wire } from "@chopin/protocol";
import type { PlannerChannel } from "../harness/session";
import type { ModelChoiceDeps } from "./model-choice";
import type { Socket } from "../wire";

installJobCleanup();

function speaking(handle: string): Socket {
	return { data: { handle, principalId: `U_${handle}` }, send() {} } as unknown as Socket;
}

/**
 * A Copilot SDK Chat whose Planner owner (`gho_test`) differs from its members, ana and bo, signed
 * in here; cy is not. Each turn records the token its session's credential gives as it runs.
 */
function copilot() {
	let h = harness();
	h.context.config = { ...h.context.config, harness: "copilot-sdk" };
	let expiresAt = new Date(Date.now() + 60 * 60 * 1000);
	let login = (userId: string) => ({
		user: { id: userId, login: userId.slice(2) },
		session: { id: `login-${userId}`, expiresAt },
		access: { token: `gho_${userId.slice(2)}`, revision: 1, expiresAt },
	});
	let sessions = h.context.auth.sessions as unknown as Record<string, unknown>;
	let owner = sessions.resolve as (id: string) => Promise<unknown>;
	h.context.auth.sessions = {
		...sessions,
		// The Planner owner's own login, which the turn's claimant session names here.
		resolve: async (id: string) =>
			id.startsWith("login-")
				? login(id.slice(6))
				: { ...(await owner(id) as object), user: { id: "U_owner", login: "owner" } },
		forUser: async (userId: string) =>
			["U_ana", "U_bo"].includes(userId) ? login(userId) : undefined,
	} as never;
	let ran: Array<string | undefined> = [];
	/** The model each turn was asked to run, beside the token it ran on. */
	let models: Array<string | undefined> = [];
	h.context.openPlannerSession = async (_binding, channel: PlannerChannel) => {
		let session = h.session();
		return {
			ok: true,
			value: {
				...session,
				stream: (...args: Parameters<typeof session.stream>) => {
					ran.push(channel.payerToken?.());
					models.push(args[2]?.model);
					return session.stream(...args);
				},
			},
		};
	};
	/** Ends the `turns`th turn once its session has been asked for it. */
	let finish = async (turns: number) => {
		await until(() => h.prompts.length === turns);
		h.emit("session.idle");
		await until(() => !h.chat.busy);
	};
	return { h, ran, models, finish };
}

test("each Copilot SDK turn runs on the GitHub token of the member who sent it, alternating, never the Planner owner's", async () => {
	let { h, ran, finish } = copilot();
	await Chat.send(h.context, speaking("ana"), member("@chopin draft the rollout"));
	await finish(1);
	await Chat.send(h.context, speaking("bo"), member("@chopin add the rollback"));
	await finish(2);
	await Chat.send(h.context, speaking("ana"), member("@chopin tighten it"));
	await finish(3);
	expect(ran).toEqual(["gho_ana", "gho_bo", "gho_ana"]);
	expect(h.chat.payerToken).toBeUndefined();
});

test("a Copilot SDK turn of a member not signed in here, or one nobody caused, runs on nobody's token and Chat says why", async () => {
	let { h, ran } = copilot();
	await Chat.send(h.context, speaking("cy"), member("@chopin draft the rollout"));
	await until(() => !h.chat.busy);
	expect(ran).toEqual([]);
	expect(h.chat.entries.at(-1)?.text).toBe(
		"chopin answers on the GitHub Copilot of whoever asked, and @cy isn't signed in to Chopin "
			+ "now, so it didn't start. @cy can sign in again, then try again.",
	);
	await Chat.instruct(h.context, "chopin", "Check the plan.", "Checking the plan");
	await until(() => !h.chat.busy);
	expect(ran).toEqual([]);
	expect(h.chat.entries.at(-1)?.text).toBe(NO_PAYER);
});

test("each Copilot SDK turn runs a model the sender's own Copilot offers: the document's, else their default, even with an operator MODEL they lack; one whose Copilot can't be listed and lacks the default is refused in their name, in Chat and in a thread", async () => {
	let { h, ran, models, finish } = copilot();
	let opus = { id: "claude-opus-5.5", name: "Claude Opus 5.5" };
	let sol = { id: DEFAULT_COPILOT_MODEL, name: "GPT-6.1 Sol" };
	// Each member's own Copilot, as `copilotModels` lists it for them; ana's plan has Opus, bo's not.
	let lists: Record<string, Wire.ModelCatalog | undefined> = {
		U_ana: copilotCatalog([opus, sol], undefined),
		U_bo: copilotCatalog([sol], undefined),
	};
	let choice: { model?: string; modelName?: string } = { model: opus.id, modelName: opus.name };
	let deps: ModelChoiceDeps = {
		catalog: async () => undefined,
		holder: () => null,
		copilot: true,
		accounts: async userId => lists[userId],
		storage: {
			plannerModelChoices: {
				get: async () => ({ channelId: "doc", ...choice, userId: "U_ana", updatedAt: new Date() }),
			},
		} as never,
		lease: () => ({}) as never,
	};
	h.context.modelChoice = payer => turnModel(deps, "doc", payer);
	let offers = (token: string) => lists[`U_${token.slice(4)}`]?.models.map(model => model.id);
	h.context.modelOffered = async (token, model) => offers(token)?.includes(model) ?? false;
	await Chat.send(h.context, speaking("bo"), member("@chopin draft the rollout"));
	await finish(1);
	await Chat.send(h.context, speaking("ana"), member("@chopin and the budget"));
	await finish(2);
	expect(ran).toEqual(["gho_bo", "gho_ana"]);
	expect(models).toEqual([sol.id, opus.id]);
	expect(h.chat.entries.map(entry => entry.text)).toContain(
		"This turn runs GPT-6.1 Sol, the default of @bo's GitHub Copilot: it doesn't offer Claude Opus 5.5.",
	);
	// The operator's MODEL is one bo's Copilot lacks: their own default runs, as the adapter would.
	h.context.config = { ...h.context.config, model: opus.id };
	choice = {};
	lists.U_bo = copilotCatalog([sol], opus.id);
	await Chat.send(h.context, speaking("bo"), member("@chopin and the rollback"));
	await finish(3);
	expect(models.at(-1)).toBe(sol.id);
	// Bo's Copilot can't be listed now, and doesn't offer the operator's MODEL a turn would run.
	lists.U_bo = undefined;
	h.context.modelOffered = async (token, model) => token === "gho_bo" ? model === sol.id : true;
	await Chat.send(h.context, speaking("bo"), member("@chopin draft the rollout"));
	await until(() => !h.chat.busy);
	expect(ran).toHaveLength(3);
	let refused = "chopin answers on the GitHub Copilot of whoever asked, and @bo's Copilot doesn't "
		+ "offer claude-opus-5.5, the model it runs when the document's isn't offered, so it didn't "
		+ "start. Choose a model @bo's Copilot offers, then try again.";
	expect(h.chat.entries.at(-1)?.text).toBe(refused);
	expect(h.chat.entries.at(-1)?.turnFailure).not.toMatchObject({ code: "no-ai-account" });
	// The same in a thread, whose turns are checked the same way.
	let root = crypto.randomUUID();
	await Threads.sendMessage(h.context, speaking("bo"), {
		...member("Thread root"),
		requestId: root,
		to: "room",
	} as never);
	await Threads.sendMessage(h.context, speaking("bo"), {
		...member("@chopin draft in the thread"),
		thread: root,
	} as never);
	await until(() => h.chat.childChats?.get(root)?.entries.at(-1)?.text === refused);
	expect(ran).toHaveLength(3);
});
