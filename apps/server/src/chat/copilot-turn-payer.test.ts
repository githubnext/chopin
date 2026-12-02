/**
 * Under `HARNESS=copilot-sdk` a Planner turn runs on the GitHub token, and so the Copilot, of the
 * person who caused it, never the document's Planner owner's.
 */
import { expect, test } from "bun:test";

import { NO_PAYER } from "../ai/payer";
import * as Chat from "./service";
import { harness, installJobCleanup, member, until } from "./job.test-fixtures";

import type { PlannerChannel } from "../harness/session";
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
	h.context.openPlannerSession = async (_binding, channel: PlannerChannel) => {
		let session = h.session();
		return {
			ok: true,
			value: {
				...session,
				stream: (...args: Parameters<typeof session.stream>) => {
					ran.push(channel.payerToken?.());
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
	return { h, ran, finish };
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

test("a Copilot SDK turn whose model the sender's Copilot doesn't offer is refused in their name, while one whose Copilot does runs it", async () => {
	let { h, ran, finish } = copilot();
	h.context.modelChoice = async () => ({ model: "claude-opus-5.5" });
	let asked: Array<[string, string]> = [];
	h.context.modelOffered = async (token, model) => {
		asked.push([token, model]);
		return token === "gho_ana";
	};
	await Chat.send(h.context, speaking("bo"), member("@chopin draft the rollout"));
	await until(() => !h.chat.busy);
	expect(ran).toEqual([]);
	expect(h.chat.entries.at(-1)?.text).toBe(
		"chopin answers on the AI account of whoever asked, and @bo's accounts don't offer "
			+ "claude-opus-5.5, so it didn't start. Choose another model, or @bo can connect an account "
			+ "that offers it in AI accounts.",
	);
	expect(h.chat.entries.at(-1)?.turnFailure).toMatchObject({ code: "no-ai-account" });
	await Chat.send(h.context, speaking("ana"), member("@chopin draft the rollout"));
	await finish(1);
	expect(ran).toEqual(["gho_ana"]);
	expect(asked).toEqual([["gho_bo", "claude-opus-5.5"], ["gho_ana", "claude-opus-5.5"]]);
});
