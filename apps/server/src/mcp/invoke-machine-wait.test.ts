/**
 * `invoke_planner` from an OAuth grant, as `/mcp` serves it, while a machine starts the document's
 * Planner: the call is answered at once with `waiting: true` and what happens next, a retry under
 * its key posts nothing, and the Planner that attaches runs it once, only while the caller's grant,
 * their Chopin login and their sign-ins still stand.
 */
import { afterEach, expect, test } from "bun:test";
import { refusal } from "@chopin/protocol/reasons";

import { plannerWork, Sessions } from "../auth/session";
import * as Chat from "../chat/service";
import { INVOKE_WAITING } from "../mcp";
import { rooted } from "../testing/rooted";
import { hosted } from "./hosted";
import { invokeRouted, keptCallerStands, SystemTurns } from "./invoke";

import type { HostedAuth } from "../auth/routes";
import type { GitHub } from "../github/client";
import type { InvokePlannerInput } from "../mcp";
import type { OAuthServer } from "../oauth/server";
import type { HostedCaller } from "./hosted";

let cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (let cleanup of cleanups.splice(0)) await cleanup();
});

const INSTRUCTION = "Summarize the open findings.";
const GRANT = "grant-ana";
const turn = { session: "S_planner", turn: "T_1" };

async function served() {
	let fixture = await rooted({ root: "# Root\n\nRoot prose.\n", child: "# Child\n\nFinding.\n" });
	cleanups.push(fixture.close);
	let { storage, root, user } = fixture;
	let lease = (await storage.leases.acquire("mcp-writer", "test", 60_000))!;
	let grantLive = true;
	let oauth = {
		resource: "http://localhost:8795/mcp",
		current: async (grantId: string) => grantLive && grantId === GRANT ? { user } : undefined,
	} as unknown as OAuthServer;
	let github = {
		repository: async (_token: string, owner: string, name: string) => ({
			id: fixture.repository.id,
			owner,
			name,
			fullName: `${owner}/${name}`,
			private: true,
			url: `https://github.test/${owner}/${name}`,
			defaultBranch: "main",
			permissions: { pull: true, push: true, admin: false },
		}),
	} as unknown as GitHub;
	let auth: HostedAuth = {
		...root.context.auth,
		config: { ...root.context.auth.config, origin: "http://localhost:8795" },
		github,
		oauth,
	};
	// A machine is starting the document's Planner; what waits is checked as `main.ts` checks it.
	root.context.plannerNotAttached = async () => refusal("still-starting");
	root.context.callerStands = keptCallerStands(auth);
	let adapter = hosted(auth, { lease: () => lease }, {
		invokePlanner: input =>
			invokeRouted({
				channels: storage.channels,
				deleting: () => false,
				transition: (_id, action) => action(),
				open: async () => ({ context: root.context, release: () => {} }),
				plannerAccount: () => undefined,
				systemTurns: new SystemTurns(),
			}, input),
	});
	let caller: HostedCaller = {
		oauthToken: "gho_ana",
		user,
		grant: GRANT,
		standing: async () => grantLive ? "standing" : "ended",
	};
	return {
		...fixture,
		auth,
		invoke: (input: InvokePlannerInput, as: HostedCaller = caller) =>
			adapter.invoke!.invoke(as, input),
		posted: () => root.plan.chat.entries.filter(entry => entry.text === INSTRUCTION),
		endGrant: () => {
			grantLive = false;
		},
		/** Its Planner attaches: the line is told, as `resumeLine` tells it. */
		attach: () => {
			root.context.plannerNotAttached = undefined;
			Chat.resume(root.context);
		},
	};
}

test("an instruction sent while the Planner's machine starts is answered at once as waiting, a retry under its key posts nothing, and the Planner that attaches runs it once", async () => {
	let { attach, invoke, posted, root, storage, turns } = await served();
	let request = { id: root.channel.id, instruction: INSTRUCTION, idempotencyKey: "hand-off" };
	let first = await invoke(request);
	expect(first).toMatchObject({
		kind: "invoked",
		document: { id: root.channel.id, title: "Root" },
		waiting: true,
	});
	expect(posted()).toHaveLength(1);
	expect(posted()[0]!.queued).toMatchObject({ position: 1, machine: true });
	expect(INVOKE_WAITING).toContain("waits in its Chat and runs once the Planner is ready");
	// The retry answers the document and posts nothing.
	let again = await invoke(request);
	expect(again).toMatchObject({ kind: "invoked", document: { id: root.channel.id } });
	expect(posted()).toHaveLength(1);
	expect((await storage.chatQueue.list(root.channel.id)).map(row => row.caller)).toEqual([
		{ asked: expect.any(String), generation: expect.any(Number), grant: GRANT },
	]);
	await Bun.sleep(20);
	expect(turns.prompts).toEqual([]);
	attach();
	attach();
	await turns.started(1);
	await Bun.sleep(20);
	expect(turns.prompts).toHaveLength(1);
	expect(turns.prompts[0]).toContain(INSTRUCTION);
	expect(await invoke(request)).toMatchObject({ kind: "invoked" });
	await Bun.sleep(20);
	expect(posted()).toHaveLength(1);
	expect(turns.prompts).toHaveLength(1);
});

test("a sign-out everywhere after the call lets the waiting instruction go as the Planner attaches, saying so, and no turn starts", async () => {
	let { attach, auth, invoke, posted, root, turns, user } = await served();
	expect(await invoke({ id: root.channel.id, instruction: INSTRUCTION }))
		.toMatchObject({ kind: "invoked", waiting: true });
	await auth.sessions.signOutEverywhere(user.id);
	attach();
	await Bun.sleep(50);
	expect(turns.prompts).toEqual([]);
	expect(posted()[0]!.queued?.position).toBeUndefined();
	expect(root.plan.chat.entries.at(-1)?.text).toContain(
		"its sender's Chopin sign-in, or the access of the MCP client that sent it, ended",
	);
});

test("a grant that ended while it waited lets it go too, and no turn starts", async () => {
	let { attach, endGrant, invoke, root, turns } = await served();
	expect(await invoke({ id: root.channel.id, instruction: INSTRUCTION }))
		.toMatchObject({ kind: "invoked", waiting: true });
	endGrant();
	attach();
	await Bun.sleep(50);
	expect(turns.prompts).toEqual([]);
	expect(root.plan.chat.queue).toEqual([]);
});

test("a caller without a grant, and a start that failed, are still refused planner-not-attached, posting nothing", async () => {
	let { invoke, posted, root, user } = await served();
	let request = { id: root.channel.id, instruction: INSTRUCTION };
	// A person's own GitHub token: nothing to ask about again later.
	expect(await invoke(request, { oauthToken: "gho_ana", user }))
		.toMatchObject({ kind: "refused", code: "planner-not-attached" });
	root.context.plannerNotAttached = async () => refusal("cant-start", "its machine didn't boot");
	expect(await invoke(request)).toMatchObject({ kind: "refused", code: "planner-not-attached" });
	root.context.plannerNotAttached = async () => refusal("no-machine");
	expect(await invoke(request)).toMatchObject({ kind: "refused", code: "planner-not-attached" });
	expect(posted()).toEqual([]);
});

test("after a restart that hasn't opened the caller's stored login yet, a kept instruction's caller can't be told about, rather than ended, until storage says it signed out", async () => {
	let { auth, invoke, root, storage, user } = await served();
	expect(await invoke({ id: root.channel.id, instruction: INSTRUCTION }))
		.toMatchObject({ kind: "invoked", waiting: true });
	let [row] = await storage.chatQueue.list(root.channel.id);
	// The next process, whose Key Vault couldn't open that login yet: storage still keeps it.
	let restarted = keptCallerStands({ ...auth, sessions: new Sessions(storage, false) });
	expect(await restarted(user.id, row!.sessionId, row!.caller!)).toBeUndefined();
	// Here, where it's open, the caller stands.
	expect(await keptCallerStands(auth)(user.id, row!.sessionId, row!.caller!)).toBe(true);
	await auth.sessions.signOutEverywhere(user.id);
	expect(await restarted(user.id, row!.sessionId, row!.caller!)).toBe(false);
	expect(await keptCallerStands(auth)(user.id, row!.sessionId, row!.caller!)).toBe(false);
});

test("a browser signing out of the very login the call was sent from ends its caller, though that login stays open for work resting on it and the grant still stands", async () => {
	let { auth, invoke, login, root, storage, user } = await served();
	expect(await invoke({ id: root.channel.id, instruction: INSTRUCTION }))
		.toMatchObject({ kind: "invoked", waiting: true });
	let [row] = await storage.chatQueue.list(root.channel.id);
	let stands = keptCallerStands(auth);
	expect(await stands(user.id, row!.sessionId, row!.caller!)).toBe(true);
	// A Planner turn rests on that login, and its browser signs out: the login stays open for that
	// turn alone.
	expect(await auth.sessions.rest(login.id, plannerWork("D_planning"), turn)).toBe(true);
	let cookie = login.cookie.split(";", 1)[0]!;
	let signOut = new Request("http://localhost:8795/api/session", { headers: { cookie } });
	expect(await auth.sessions.revoke(signOut)).toBe(login.id);
	expect(auth.sessions.held(login.id)).toBe(true);
	expect(await stands(user.id, row!.sessionId, row!.caller!)).toBe(false);
});

test("a client disconnected while its caller's sign-in is read again, with the browser still signed in, ends that caller", async () => {
	let { auth, endGrant, invoke, root, storage, user } = await served();
	expect(await invoke({ id: root.channel.id, instruction: INSTRUCTION }))
		.toMatchObject({ kind: "invoked", waiting: true });
	let [row] = await storage.chatQueue.list(root.channel.id);
	let stands = keptCallerStands(auth);
	expect(await stands(user.id, row!.sessionId, row!.caller!)).toBe(true);
	// The person disconnects the MCP client as its login is read from storage once more: the grant
	// ends, the browser stays signed in.
	let read = storage.sessions.get.bind(storage.sessions);
	let reads = 0;
	storage.sessions.get = async (...args) => {
		if (++reads === 2) endGrant();
		return await read(...args);
	};
	expect(await stands(user.id, row!.sessionId, row!.caller!)).toBe(false);
	expect(reads).toBe(2);
	expect(auth.sessions.browsing(row!.sessionId!)).toBe(true);
});
