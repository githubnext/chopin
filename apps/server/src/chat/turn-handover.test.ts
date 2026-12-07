import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { createHash } from "node:crypto";

import { ActiveOwnerBindings } from "../agent/active-owner";
import { AdmissionDenied } from "../auth/admission";
import { Sessions } from "../auth/session";
import { decideReplying } from "../conversation-plan/decisions.test-fixtures";
import { createPlannerAgent } from "../harness/agents";
import { createRemoteAdapter } from "../harness/remote/adapter";
import { notAttachedRefusal, PlannerAttachments } from "../harness/remote/attachments";
import { handedTurn } from "../harness/remote/handed-turns";
import { openPlannerSession } from "../harness/session";
import * as Plan from "../plan/service";
import { configured } from "../testing/config";
import {
	finishTurn,
	LINK_PERSISTENCE,
	linkAuth,
	linkServer,
	MEMBER_TOKEN,
	rawLink,
	RIVAL_TOKEN,
} from "../testing/agent-link";
import { connectAgent } from "@chopin/agent-link/client";
import * as Chat from "./service";
import * as Threads from "./threads";
import { holdsMachineMay, storedMachineMay } from "../testing/machine-may";
import { Machines } from "../auth/machines";
import { MachinePlanners } from "../harness/remote/machine-planners";
import { runnerKey } from "../experiments/runner-key";

import type { Server } from "bun";
import type { AgentHandlers, TurnContext } from "@chopin/agent-link/client";
import type { HostedAuth } from "../auth/routes";
import type { PlannerSession } from "../harness/session";
import type { Lease, PlannerLinkHold } from "../storage/model";
import type { Socket, SocketData } from "../wire";

let cleanups: Array<() => unknown> = [];
afterEach(async () => {
	for (let cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

const REMOTE = { HARNESS: "remote", BACKGROUND_JOBS: "off" };
const OFFER = "decision-option-previews, resumable-sessions, restart-notice, turn-handover";
const WINDOW_MS = 10_000;

async function until(check: () => boolean | Promise<boolean>, ms = 4_000) {
	for (let deadline = Date.now() + ms; Date.now() < deadline; await Bun.sleep(5)) {
		if (await check()) return;
	}
	throw new Error("the condition did not hold in time");
}

type Linked = Awaited<ReturnType<typeof linkAuth>>;
type Raw = Awaited<ReturnType<typeof rawLink>>;

/**
 * One Chopin process over the shared database: its writer lease, its agent connection server and
 * holds, and the document's Chat served under `HARNESS=remote` as `main.ts` serves it.
 */
async function startProcess(
	linked: Linked,
	name: string,
	options: {
		sessions?: Sessions;
		failHoldWrites?: () => boolean;
		/** Whether removing a hold row fails, as a database that is not there does. */
		failHoldDeletes?: () => boolean;
		/** Keeps holds in memory only, as `AUTH_MODE=local` does: no process takes over from it. */
		memoryHolds?: boolean;
		/** How often each link checks its access again, as `REVALIDATE_EVERY_MS` does in production. */
		revalidateEveryMs?: number;
		/** Waits before a hold row is written, as a slow database does. */
		holdWrite?: (hold: PlannerLinkHold) => Promise<void> | undefined;
		/** Runs once a hold row is in the database. */
		holdWritten?: (hold: PlannerLinkHold) => void;
		/** Waits before Chat's transcript is saved, as a slow database does. */
		saving?: () => Promise<void> | undefined;
		/** Runs once Chat's transcript is saved, before what follows the save. */
		saved?: () => Promise<void> | undefined;
		/** Pool machines' Planners, which attach with a machine's credential, read with `sessions`. */
		planners?: (sessions: Sessions) => MachinePlanners;
	} = {},
) {
	let { storage, channel, logins } = linked;
	let lease = (await storage.leases.acquire("chopin:writer", name, 60_000))! as Lease;
	let auth = (options.sessions
		? { ...linked.auth, sessions: options.sessions }
		: linked.auth) as typeof linked.auth;
	/** Killed: nothing it does reaches storage any more. */
	let killed = false;
	/** The Planner sessions it opened, each registered with this runtime's remote Planners. */
	let opened: PlannerSession[] = [];
	let attachments = new PlannerAttachments(auth, 60_000, {
		machineMay: holdsMachineMay(auth.storage),
		...options.memoryHolds ? {} : {
			store: {
				put: async hold => {
					await options.holdWrite?.(hold);
					if (killed || options.failHoldWrites?.()) throw new Error("the database is not there");
					await storage.plannerHolds.put(lease, hold);
					options.holdWritten?.(hold);
				},
				delete: async id => {
					if (killed || options.failHoldDeletes?.()) throw new Error("the database is not there");
					await storage.plannerHolds.delete(lease, id);
				},
			},
		},
	});
	await attachments.restore(await storage.plannerHolds.list());
	let server = linkServer(
		auth,
		2_000,
		options.revalidateEveryMs,
		60_000,
		undefined,
		options.planners?.(options.sessions ?? linked.sessions),
		{ attachments },
	);
	cleanups.push(server.stop);
	let events: Array<{ kind: string; [key: string]: unknown }> = [];
	let publisher = {
		publish(_topic: string, message: string) {
			events.push(JSON.parse(message));
		},
	} as unknown as Server<SocketData>;
	let plan = await Plan.open(channel.id, {
		storage,
		lease: () => lease,
		fatal: error => {
			if (!killed) throw error;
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
			await attachments.confirmed(channel.id)
				? undefined
				: attachments.unavailable(channel.id) ?? notAttachedRefusal("", "octo-org/score"),
		activeOwner: () => owners.resolve(channel.id),
		persist: async () => {
			await options.saving?.();
			await Plan.persist(plan);
			await options.saved?.();
		},
		openPlannerSession: async (binding, opening) => {
			let result = await openPlannerSession(binding, opening, {
				githubTools: async () => ({ ok: true, value: {} }),
				createSandbox: async () =>
					({
						defaultWorkingDirectory: "/tmp",
						run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
						destroy: async () => {},
					}) as never,
				registerCredential: () => () => {},
				agent,
			});
			if (result.ok) opened.push(result.value);
			return result;
		},
	};
	let closed = false;
	let close = async () => {
		if (closed) return;
		closed = true;
		owners.revokeAll();
		await Chat.close(plan.chat);
		await Plan.close(plan);
	};
	cleanups.push(close);
	let replies: Array<{ kind: string; rid?: string; [key: string]: unknown }> = [];
	let ws = {
		data: { handle: "rival", principalId: "U_rival", sessionId: logins.get("rival") },
		send(text: string) {
			replies.push(JSON.parse(text));
		},
	} as unknown as Socket;
	let send = async (text: string) => {
		let rid = crypto.randomUUID();
		await Chat.send(context, ws, {
			kind: "chat:send",
			rid,
			requestId: crypto.randomUUID(),
			to: "planner",
			text,
			ts: 0,
		} as never);
		return replies.find(reply => reply.rid === rid);
	};
	/**
	 * Killed, as by SIGKILL: it runs nothing more that reaches storage, its writer lease lapses, and
	 * its clients' sockets drop. Nothing of it is closed or cut.
	 */
	let kill = async () => {
		killed = true;
		closed = true;
		// Nothing it had scheduled runs: a killed process checkpoints nothing more.
		let durable = plan.persistence;
		durable.closing = true;
		clearTimeout(durable.checkpointTimer);
		durable.checkpointTimer = undefined;
		await storage.leases.release(lease);
		// Nor does it keep anything in memory, or say anything more: its sockets end with no close
		// frame, and this runtime's registry of remote Planners, which every process of a test shares,
		// lets go of its sessions, those its Chat never let go of included, such as one waiting on a
		// question, for the next process to open them again.
		for (let socket of server.sockets) socket.terminate();
		await Promise.all(opened.splice(0).map(session => session.destroy().catch(() => {})));
	};
	return { lease, server, attachments, plan, context, events, send, close, kill };
}

type Process = Awaited<ReturnType<typeof startProcess>>;

/** A client that numbers its frames, as one that offered `turn-handover` does. */
function frames(raw: Raw, session: string, turn: string, from = 1, numbered = true) {
	let seq = from - 1;
	let send = raw.send;
	raw = {
		...raw,
		send: (message: unknown) => {
			let { seq: _, ...unnumbered } = message as Record<string, unknown>;
			send(numbered ? message : unnumbered);
		},
	};
	return {
		get seq() {
			return seq;
		},
		tools: () => raw.send({ type: "tools", session, turn, names: [], seq: ++seq }),
		text: (id: string, delta: string) =>
			raw.send({
				type: "part",
				session,
				turn,
				part: { type: "text-delta", id, delta },
				seq: ++seq,
			}),
		call: (toolCallId: string, toolName: string, input: unknown) =>
			raw.send({
				type: "host-tool-call",
				session,
				turn,
				toolCallId,
				toolName,
				input: JSON.stringify(input),
				seq: ++seq,
			}),
		/** The model's step and turn finish, as a client's harness reports them. */
		finish: () => {
			let usage = { inputTokens: {}, outputTokens: {} };
			let reason = { unified: "stop" };
			raw.send({
				type: "part",
				session,
				turn,
				part: { type: "finish-step", finishReason: reason, usage },
				seq: ++seq,
			});
			raw.send({
				type: "part",
				session,
				turn,
				part: { type: "finish", finishReason: reason, totalUsage: usage },
				seq: ++seq,
			});
		},
		end: (status: "finished" | "aborted" = "finished") =>
			raw.send({ type: "turn-end", session, turn, status, seq: ++seq }),
		/** Sends again, under `at`, what a client that kept its frames would. */
		again: (at: number, message: Record<string, unknown>) => raw.send({ ...message, seq: at }),
	};
}

/**
 * Resolves once the server has taken every frame `raw` sent before this: it answers at once a call
 * that names no turn of `session`, and takes a link's frames in order.
 */
async function taken(raw: Raw, session: string): Promise<void> {
	let probe = `probe-${crypto.randomUUID()}`;
	raw.send({
		type: "host-tool-call",
		session,
		turn: probe,
		toolCallId: probe,
		toolName: "read_plan",
		input: "{}",
		seq: 1,
	});
	await result(raw, probe);
}

async function result(raw: Raw, toolCallId: string): Promise<any> {
	await until(() =>
		raw.messages.some(message =>
			message.type === "host-tool-result" && message.toolCallId === toolCallId
		)
	);
	let found = raw.messages.find(message =>
		message.type === "host-tool-result" && message.toolCallId === toolCallId
	);
	raw.messages.splice(raw.messages.indexOf(found), 1);
	return found;
}

/**
 * A deploy with a turn running on a client that offered `turn-handover`: the first process has
 * applied a text frame, a write (applied) and a read, and the turn goes on writing on the client.
 */
async function deploy(
	offer = OFFER,
	firstOptions: Parameters<typeof startProcess>[2] = {},
	/** Sets the first process's hooks up before the turn starts. */
	prepare?: (context: Chat.Room) => void,
) {
	let linked = await linkAuth(undefined, { persistent: true });
	let first = await startProcess(linked, "first", firstOptions);
	prepare?.(first.context);
	let raw = await rawLink(first.server.url, MEMBER_TOKEN, offer);
	raw.send({ type: "attach", version: 1, document: linked.channel.id });
	let attached = await raw.next("attached");
	raw.send({ type: "resume", sessions: [] });
	await raw.next("resumed");
	expect(await first.send("@chopin write it")).toMatchObject({ kind: "chat:send" });
	let start = await raw.next("start");
	raw.send({ type: "started", session: start.session });
	let turn = await raw.next("turn");
	let client = frames(raw, start.session, turn.turn, 1, offer.includes("turn-handover"));
	client.tools();
	client.text("t1", "Writing");
	client.call("call-edit", "edit_plan", {
		revision: first.plan.revision,
		operations: [{ op: "replace_root", source: "# Plan\n\nApplied once.\n" }],
	});
	let edited = await result(raw, "call-edit").catch(error => {
		throw new Error(`${error} ${JSON.stringify(raw.messages)}`);
	});
	expect(edited.isError).toBeUndefined();
	client.call("call-read", "read_plan", {});
	await result(raw, "call-read");
	await until(() =>
		first.context.chat.entries.some(entry =>
			entry.tools?.some(tool => tool.name === "read_plan" && tool.status === "done")
		)
	);
	return {
		linked,
		first,
		raw,
		session: start.session,
		turn: turn.turn as string,
		client,
		attached,
	};
}

type Deployed = Awaited<ReturnType<typeof deploy>>;

/**
 * What `main.ts` does at its drain and cut, in its order: the running turn handed over and its hold
 * written while still serving, then the commit, the hold written again, the release and the close.
 */
async function cut(
	d: Deployed,
	options: {
		withinMs?: number;
		windowMs?: number;
		/** Changes what the cut writes, as a store that kept something else would. */
		tamper?: (rows: PlannerLinkHold[]) => void;
		/** Time the cut spends after it took the holds' state and before it closes the links. */
		frozen?: () => Promise<void>;
		/** Runs once the cut tried to hand the running turn over, before it cuts it or closes. */
		handed?: () => void;
	} = {},
) {
	return await cutProcess(d.linked, d.first, options);
}

async function cutProcess(
	linked: Linked,
	first: Process,
	options: Parameters<typeof cut>[1] = {},
) {
	first.attachments.shutdown();
	let handed = await Chat.handTurnOver(
		first.context,
		() => first.attachments.keepHandedTurn(linked.channel.id),
		options.withinMs ?? 30_000,
		Chat.RESTART_INTERRUPTED,
	);
	options.handed?.();
	if (!handed) {
		Chat.interrupt(first.context.chat, Chat.RESTART_INTERRUPTED);
		await Chat.settled(first.context.chat);
	}
	await first.close();
	let rows = first.attachments.freeze(options.windowMs ?? WINDOW_MS);
	options.tamper?.(rows);
	await options.frozen?.();
	await first.attachments.persist(rows);
	for (let link of first.server.links) link.restart(options.windowMs ?? WINDOW_MS);
	await linked.storage.leases.release(first.lease);
	return { handed, rows };
}

/** The next process: it takes the lease, rebuilds the holds and opens the document. */
async function takeOver(
	d: { linked: Linked },
	options: {
		failHoldWrites?: () => boolean;
		name?: string;
		revalidateEveryMs?: number;
		/** Finds the document's repository for the turn taken back, as `main.ts` asks GitHub. */
		repository?: () => Promise<Chat.Room["repository"] | undefined>;
		/** Waits before Chat's transcript is saved, as a slow database does. */
		saving?: () => Promise<void> | undefined;
		/** Waits before a hold row is written, as a slow database does. */
		holdWrite?: (hold: PlannerLinkHold) => Promise<void> | undefined;
		/** Runs once a hold row is in the database. */
		holdWritten?: (hold: PlannerLinkHold) => void;
		/** Pool machines' Planners, read with the process's own sign-ins. */
		planners?: (sessions: Sessions) => MachinePlanners;
	} = {},
) {
	let { linked } = d;
	let sessions = new Sessions(linked.storage, false, () => new Date(), {
		persistence: LINK_PERSISTENCE,
	});
	let second = await startProcess(linked, options.name ?? "second", { sessions, ...options });
	let adopted = Chat.adopt(second.context, options.repository);
	return {
		...second,
		adopted,
		/** The owner's browser sends its cookie to the new process. */
		async browserReturns() {
			let cookie = linked.cookies.get("member")!;
			await sessions.authenticate(
				new Request(`${linked.auth.config.origin}/api/session`, { headers: { cookie } }),
			);
		},
	};
}

async function resume(
	d: { linked: Linked; session: string; turn: string },
	next: Process,
	turns: Array<{ session: string; turn: string }> | undefined = [{
		session: d.session,
		turn: d.turn,
	}],
	token = MEMBER_TOKEN,
	offer = OFFER,
) {
	let raw = await rawLink(next.server.url, token, offer);
	raw.send({ type: "attach", version: 1, document: d.linked.channel.id });
	await raw.next("attached");
	raw.send({
		type: "resume",
		sessions: [{ session: d.session, requests: [] }],
		...(turns ? { turns } : {}),
	});
	return raw;
}

function tools(context: Chat.Room) {
	return context.chat.entries.flatMap(entry => entry.tools ?? []).map(tool => [
		tool.name,
		tool.status,
	]);
}

function said(context: Chat.Room) {
	return context.chat.entries.map(entry => entry.text);
}

describe("a remote turn a deploy hands over", () => {
	it("is taken back by the next process, which applies each frame after the cursor once and ends it in the same reply", async () => {
		let d = await deploy();
		let { handed } = await cut(d);
		expect(handed).toBe(true);
		let handover = await d.raw.next("turn-handover");
		expect(handover).toMatchObject({ session: d.session, turn: d.turn, after: 4 });
		// The client was never told the turn ended or was aborted.
		expect(d.raw.messages.some(message => message.type === "abort")).toBe(false);
		expect(await d.raw.closed).toEqual({ code: 1012, reason: "server restarting" });

		let next = await takeOver(d);
		// The turn is held open: busy, so nothing waiting in line starts beside it.
		expect(next.context.chat.busy).toBe(true);
		// The row no longer holds the turn: it is taken back by this process or none.
		let [row] = await d.linked.storage.plannerHolds.list();
		expect(row!.sessions.some(session => session.turn)).toBe(false);

		await next.browserReturns();
		let back = await resume(d, next);
		let resumed = await back.next("resumed");
		expect(resumed.turns).toEqual([{ session: d.session, turn: d.turn, after: 4 }]);
		// What the write came to, again, and the read run again, whose result had no frame after it.
		expect((await result(back, "call-edit")).output).toContain('"ok": true');
		expect(await result(back, "call-read")).toMatchObject({ turn: d.turn });

		let client = frames(back, d.session, d.turn, 5);
		// A frame the first process applied is dropped.
		client.again(2, {
			type: "part",
			session: d.session,
			turn: d.turn,
			part: { type: "text-delta", id: "t1", delta: "Writing" },
		});
		client.text("t1", " more.");
		client.finish();
		client.end();
		await next.adopted;
		await next.context.chat.running;

		expect(Plan.source(next.plan).match(/Applied once\./g)).toHaveLength(1);
		expect(said(next.context).filter(text => text.includes("Writing"))).toEqual(["Writing more."]);
		expect(said(next.context).some(text => /restart/i.test(text))).toBe(false);
		expect(tools(next.context)).toEqual([["edit_plan", "done"], ["read_plan", "done"]]);
		expect(next.context.chat.busy).toBe(false);
		expect(handedTurn(d.linked.channel.id)).toBeUndefined();
	});

	it("is the Planner turn its client ran last on the link that took it back: what it says there of saving it is heard", async () => {
		let offer = `${OFFER}, portable-idle`;
		let d = await deploy(offer);
		await cut(d);
		await d.raw.closed;
		let next = await takeOver(d);
		await next.browserReturns();
		let back = await resume(d, next, undefined, MEMBER_TOKEN, offer);
		await back.next("resumed");
		await result(back, "call-edit");
		await result(back, "call-read");
		let client = frames(back, d.session, d.turn, 5);
		client.finish();
		client.end();
		await next.adopted;
		await next.context.chat.running;
		expect(next.attachments.portable(d.linked.channel.id)).toBe(false);
		back.send({
			type: "flushed",
			session: d.session,
			turn: d.turn,
			flushed: true,
			snapshot: "snap-1",
			omitted: [],
		});
		await until(() => next.attachments.portable(d.linked.channel.id));
	});

	it("drops what the client sends after the hand-over unanswered, never saying the turn ended", async () => {
		let d = await deploy();
		d.first.attachments.shutdown();
		let handed = await Chat.handOver(d.first.context.chat, 30_000);
		expect(handed).toBeDefined();
		await d.raw.next("turn-handover");
		d.client.call("call-late", "edit_plan", { revision: 0, operations: [] });
		d.client.end();
		await Bun.sleep(100);
		expect(d.raw.messages.filter(message => message.type === "host-tool-result")).toEqual([]);
		expect(d.raw.messages.some(message => message.type === "abort")).toBe(false);
	});

	it("waits for a write already asked for to apply before telling the client, and carries its outcome", async () => {
		let d = await deploy();
		// The document's write is held, so the edit is still under way as the hand-over begins.
		let gate = Promise.withResolvers<void>();
		void Plan.exclusive(d.first.plan, () => gate.promise);
		d.client.call("call-edit-2", "edit_plan", {
			revision: d.first.plan.revision,
			operations: [{ op: "replace_root", source: "# Plan\n\nApplied twice.\n" }],
		});
		await until(() =>
			d.first.context.chat.entries.some(entry =>
				entry.tools?.some(tool => tool.id === "call-edit-2" && tool.status === "running")
			)
		);
		d.first.attachments.shutdown();
		let handing = Chat.handOver(d.first.context.chat, 30_000);
		await Bun.sleep(100);
		expect(d.raw.messages.some(message => message.type === "turn-handover")).toBe(false);
		gate.resolve();
		expect(await handing).toBeDefined();
		let handover = await d.raw.next("turn-handover");
		expect(handover.after).toBe(5);
		expect(Plan.source(d.first.plan)).toContain("Applied twice.");
		let [row] = await cutRows(d);
		let turn = row!.sessions[0]!.turn!;
		// Every write of the turn, the one applied before the hand-over began too.
		expect(turn.decided.map(call => [call.toolCallId, call.isError ?? false])).toEqual([
			["call-edit", false],
			["call-edit-2", false],
		]);
		// The read had a frame after its result; nothing is owed.
		expect(turn.rerun).toEqual([]);
		// What it came to goes with the turn: this process sends the client nothing of it.
		expect(d.raw.messages.some(message => message.toolCallId === "call-edit-2")).toBe(false);
		expect(tools(d.first.context)).toContainEqual(["edit_plan", "done"]);
	});
});

describe("a remote turn nobody takes back", () => {
	it("ends at its deadline saying the machine did not reconnect, each write with what it came to, and the line moves on", async () => {
		let d = await deploy();
		await cut(d, { withinMs: 300, windowMs: 100 });
		let next = await takeOver(d);
		// Its person is signed in to the new process: what's missing is their machine.
		await next.browserReturns();
		expect(next.context.chat.busy).toBe(true);
		await next.adopted;
		await until(() => !next.context.chat.busy);
		let text = said(next.context);
		expect(text.at(-1)).toContain("@member's machine didn't reconnect, so it stopped here");
		expect(next.context.chat.entries.at(-1)?.turnFailure).toMatchObject({ kind: "error" });
		expect(tools(next.context)).toEqual([["edit_plan", "done"], ["read_plan", "done"]]);
		expect(next.context.chat.entries.some(entry => entry.streaming)).toBe(false);
		// Its session held nothing else, so it went with it: a client back later is given nothing.
		await next.browserReturns();
		let late = await resume(d, next);
		expect(await late.next("resumed")).toMatchObject({ sessions: [], turns: [] });
	});

	it("ends at its deadline saying its person must sign in again where they aren't signed in, and where", async () => {
		let d = await deploy();
		await cut(d, { withinMs: 300, windowMs: 100 });
		// Its person signed out before the deploy: no sign-in of theirs comes back.
		let next = await takeOver(d);
		await next.adopted;
		await until(() => !next.context.chat.busy);
		expect(said(next.context).at(-1)).toContain(
			"Chopin restarted during this reply and @member isn't signed in to Chopin now, so it stopped "
				+ "here. Once they sign in again at https://chopin.test, ask again.",
		);
		expect(said(next.context).join("\n")).not.toContain("didn't reconnect");
	});

	it("ends at once when its client comes back without it", async () => {
		let d = await deploy();
		await cut(d);
		let next = await takeOver(d);
		await next.browserReturns();
		let back = await resume(d, next, []);
		expect(await back.next("resumed")).toMatchObject({ turns: [] });
		await next.adopted;
		expect(said(next.context).at(-1)).toContain("came back without it");
		expect(next.context.chat.busy).toBe(false);
	});

	it("is not given to a resume that names another turn of the session", async () => {
		let d = await deploy();
		await cut(d);
		let next = await takeOver(d);
		await next.browserReturns();
		let back = await resume(d, next, [{ session: d.session, turn: "another-turn" }]);
		expect(await back.next("resumed")).toMatchObject({ turns: [] });
		await next.adopted;
		expect(said(next.context).at(-1)).toContain("came back without it");
	});

	it("is not taken back when the transcript is not the one the hand-over was written beside, and still says what its writes came to", async () => {
		let d = await deploy();
		await cut(d, {
			tamper: rows => {
				let turn = rows[0]!.sessions[0]!.turn!;
				turn.chat = { ...turn.chat as object, guard: "another transcript" };
			},
		});
		let next = await takeOver(d);
		expect(next.context.chat.busy).toBe(false);
		expect(said(next.context).at(-1)).toBe(Chat.RESTART_INTERRUPTED);
		expect(tools(next.context)).toEqual([["edit_plan", "done"], ["read_plan", "done"]]);
		await next.browserReturns();
		let back = await resume(d, next);
		expect(await back.next("resumed")).toMatchObject({ turns: [] });
	});

	it("is not taken back by a process that could not take it out of the hold, so no later one takes it back twice", async () => {
		let d = await deploy();
		await cut(d);
		let next = await takeOver(d, { failHoldWrites: () => true });
		expect(next.context.chat.busy).toBe(false);
		expect(said(next.context).at(-1)).toBe(Chat.RESTART_INTERRUPTED);
		expect(tools(next.context)).toEqual([["edit_plan", "done"], ["read_plan", "done"]]);
		await next.browserReturns();
		let back = await resume(d, next);
		expect(await back.next("resumed")).toMatchObject({ turns: [] });
	});
});

describe("a remote turn whose hold cannot be written", () => {
	it("is ended by the process that handed it over, saying so, and its client is told to abort it", async () => {
		let failing = false;
		let d = await deploy(OFFER, { failHoldWrites: () => failing });
		failing = true;
		d.first.attachments.shutdown();
		let handed = await Chat.handTurnOver(
			d.first.context,
			() => d.first.attachments.keepHandedTurn(d.linked.channel.id),
			30_000,
			Chat.RESTART_INTERRUPTED,
		);
		expect(handed).toBe(true);
		await d.raw.next("turn-handover");
		expect(await d.raw.next("abort")).toMatchObject({ session: d.session, turn: d.turn });
		expect(said(d.first.context).at(-1)).toBe(Chat.RESTART_INTERRUPTED);
		expect(d.first.context.chat.entries.at(-1)?.turnFailure).toMatchObject({ kind: "error" });
		expect(tools(d.first.context)).toEqual([["edit_plan", "done"], ["read_plan", "done"]]);
		expect(await d.linked.storage.plannerHolds.list()).toEqual([]);
	});
});

describe("a remote turn taken back", () => {
	it("leaves no run in flight once it ends, as any turn does", async () => {
		let d = await deploy();
		await cut(d);
		let next = await takeOver(d);
		await next.browserReturns();
		let back = await resume(d, next);
		await back.next("resumed");
		await result(back, "call-edit");
		await result(back, "call-read");
		let client = frames(back, d.session, d.turn, 5);
		client.text("t1", " more.");
		client.finish();
		client.end();
		await next.adopted;
		await until(() => !next.context.chat.busy);
		// What waits for the Planner to go quiet, as a Decision's answer does, waits on no run that ended.
		await until(() => next.context.chat.running === undefined);
	});

	it("fails rather than run a host call again when a frame names one the turn already made", async () => {
		let d = await deploy();
		await cut(d);
		let next = await takeOver(d);
		await next.browserReturns();
		let back = await resume(d, next);
		await back.next("resumed");
		let client = frames(back, d.session, d.turn, 5);
		client.call("call-edit", "edit_plan", {
			revision: 0,
			operations: [{ op: "replace_root", source: "# Plan\n\nApplied again.\n" }],
		});
		await next.adopted;
		await next.context.chat.running;
		expect(Plan.source(next.plan)).not.toContain("Applied again.");
		expect(await back.next("abort")).toMatchObject({ turn: d.turn });
	});

	it("fails rather than leave a hole when the client skips a frame", async () => {
		let d = await deploy();
		await cut(d);
		let next = await takeOver(d);
		await next.browserReturns();
		let back = await resume(d, next);
		await back.next("resumed");
		let client = frames(back, d.session, d.turn, 6);
		client.text("t1", " skipped one.");
		await next.adopted;
		expect(await back.next("abort")).toMatchObject({ turn: d.turn });
		expect(said(next.context).some(text => text.includes("skipped one"))).toBe(false);
	});

	it("keeps what waited in line waiting until it ends, then starts it", async () => {
		let d = await deploy();
		// A message sent while the turn runs on a client that takes none mid-turn waits in line.
		expect(await d.first.send("@chopin then this")).toMatchObject({ kind: "chat:send" });
		expect(d.first.context.chat.queue).toHaveLength(1);
		await cut(d);
		let next = await takeOver(d);
		expect(next.context.chat.queue).toHaveLength(1);
		await next.browserReturns();
		let back = await resume(d, next);
		await back.next("resumed");
		// The machine is attached again, which starts the line (`resumeLine`): it still waits.
		Chat.resume(next.context);
		await Bun.sleep(100);
		expect(back.messages.some(message => message.type === "start" || message.type === "turn"))
			.toBe(false);
		let client = frames(back, d.session, d.turn, 5);
		client.text("t1", " done.");
		client.finish();
		client.end();
		await next.adopted;
		// The waiting message starts once the turn handed over has ended.
		await back.next("start");
	});

	it("is written back by a process that stops before its client returns, and taken back by the next", async () => {
		let d = await deploy();
		await cut(d);
		let second = await takeOver(d);
		await cutProcess(d.linked, second);
		let [row] = await d.linked.storage.plannerHolds.list();
		let turn = row!.sessions[0]!.turn!;
		expect(turn).toMatchObject({ id: d.turn, after: 4 });
		expect(turn.decided.map(call => call.toolCallId)).toEqual(["call-edit"]);
		let third = await takeOver(d, { name: "third" });
		await third.browserReturns();
		let back = await resume(d, third);
		expect((await back.next("resumed")).turns).toEqual([
			{ session: d.session, turn: d.turn, after: 4 },
		]);
	});

	it("is handed over again with every write it made, those of the process before included", async () => {
		let d = await deploy();
		await cut(d);
		let second = await takeOver(d);
		await second.browserReturns();
		let back = await resume(d, second);
		await back.next("resumed");
		let client = frames(back, d.session, d.turn, 5);
		client.call("call-edit-3", "edit_plan", {
			revision: second.plan.revision,
			operations: [{ op: "replace_root", source: "# Plan\n\nApplied in the second.\n" }],
		});
		await result(back, "call-edit-3");
		await cutProcess(d.linked, second);
		let handover = await back.next("turn-handover");
		expect(handover.after).toBe(5);
		let [row] = await d.linked.storage.plannerHolds.list();
		expect(row!.sessions[0]!.turn!.decided.map(call => call.toolCallId)).toEqual([
			"call-edit",
			"call-edit-3",
		]);
		let third = await takeOver(d, { name: "third" });
		await third.browserReturns();
		let again = await resume(d, third);
		expect((await again.next("resumed")).turns).toEqual([
			{ session: d.session, turn: d.turn, after: 5 },
		]);
		expect((await result(again, "call-edit")).output).toContain('"ok": true');
		expect((await result(again, "call-edit-3")).output).toContain('"ok": true');
		expect(Plan.source(third.plan).match(/Applied in the second\./g)).toHaveLength(1);
	});

	for (let when of ["before its run began", "while its run opens the session"] as const) {
		it(`is handed over again, as it was handed, when the next restart comes ${when}, before this process's harness took it`, async () => {
			let d = await deploy();
			await cut(d);
			let looking = Promise.withResolvers<void>();
			let found = Promise.withResolvers<void>();
			let waits = async () => {
				looking.resolve();
				await found.promise;
			};
			let second = await takeOver(
				d,
				when === "before its run began" ? { repository: async () => void await waits() } : {},
			);
			if (when === "while its run opens the session") {
				let owner = second.context.activeOwner!;
				second.context.activeOwner = async () => {
					await waits();
					return await owner();
				};
			}
			await second.browserReturns();
			let back = await resume(d, second);
			expect((await back.next("resumed")).turns).toEqual([
				{ session: d.session, turn: d.turn, after: 4 },
			]);
			await looking.promise;
			let { handed } = await cutProcess(d.linked, second, { handed: () => found.resolve() });
			expect(handed).toBe(true);
			let [row] = await d.linked.storage.plannerHolds.list();
			expect(row!.sessions[0]!.turn).toMatchObject({ id: d.turn, after: 4 });
			expect(row!.sessions[0]!.turn!.decided.map(call => call.toolCallId)).toEqual(["call-edit"]);
			expect(await back.next("turn-handover")).toMatchObject({
				session: d.session,
				turn: d.turn,
				after: 4,
			});
			expect(await back.closed).toEqual({ code: 1012, reason: "server restarting" });
			expect(back.messages.filter(message => ["abort", "destroy", "turn"].includes(message.type)))
				.toEqual([]);
			expect(said(second.context).some(text => /restart|interrupt/i.test(text))).toBe(false);

			let third = await takeOver(d, { name: "third" });
			await third.browserReturns();
			let again = await resume(d, third);
			expect((await again.next("resumed")).turns).toEqual([
				{ session: d.session, turn: d.turn, after: 4 },
			]);
			expect((await result(again, "call-edit")).output).toContain('"ok": true');
			let client = frames(again, d.session, d.turn, 5);
			client.text("t1", " more.");
			client.finish();
			client.end();
			await third.adopted;
			await third.context.chat.running;
			expect(Plan.source(third.plan).match(/Applied once\./g)).toHaveLength(1);
			expect(said(third.context).filter(text => text.includes("Writing"))).toEqual([
				"Writing more.",
			]);
			expect(third.context.chat.busy).toBe(false);
		});
	}
});

describe("a link whose access check comes due while the cut holds its state", () => {
	it("is closed for the restart, never refused, and its turn is handed over and taken back at every restart", async () => {
		let checks = { revalidateEveryMs: 5 };
		let d = await deploy(OFFER, checks);
		let slowCut = { frozen: () => Bun.sleep(60) };
		expect((await cut(d, slowCut)).handed).toBe(true);
		expect(await d.raw.closed).toEqual({ code: 1012, reason: "server restarting" });
		expect(d.raw.messages.filter(message => message.type === "refused")).toEqual([]);
		expect(d.raw.messages.some(message => message.type === "abort")).toBe(false);

		let second = await takeOver(d, checks);
		await second.browserReturns();
		let back = await resume(d, second);
		expect((await back.next("resumed")).turns).toEqual([
			{ session: d.session, turn: d.turn, after: 4 },
		]);
		let client = frames(back, d.session, d.turn, 5);
		client.text("t1", " on.");
		await until(() => second.context.chat.entries.some(entry => entry.text?.includes("on.")));

		await cutProcess(d.linked, second, slowCut);
		expect(await back.next("turn-handover")).toMatchObject({ session: d.session, turn: d.turn });
		expect(await back.closed).toEqual({ code: 1012, reason: "server restarting" });
		expect(back.messages.filter(message => message.type === "refused")).toEqual([]);
		expect(back.messages.some(message => message.type === "abort")).toBe(false);

		let third = await takeOver(d, { ...checks, name: "third" });
		await third.browserReturns();
		let again = await resume(d, third);
		expect((await again.next("resumed")).turns).toEqual([
			{ session: d.session, turn: d.turn, after: 5 },
		]);
	});

	it("is not refused by a check that was under way when the cut took its hold", async () => {
		let d = await deploy(OFFER, { revalidateEveryMs: 5 });
		let channels = d.linked.storage.channels;
		let read = channels.readAgent.bind(channels);
		let reading = Promise.withResolvers<void>();
		let gate = Promise.withResolvers<void>();
		let held = false;
		let spy = spyOn(channels, "readAgent").mockImplementation(async (...args) => {
			if (!held) {
				held = true;
				reading.resolve();
				await gate.promise;
			}
			return await read(...args);
		});
		cleanups.push(() => spy.mockRestore());
		await reading.promise;
		let { handed } = await cut(d, {
			frozen: async () => {
				gate.resolve();
				await Bun.sleep(30);
			},
		});
		expect(handed).toBe(true);
		expect(await d.raw.closed).toEqual({ code: 1012, reason: "server restarting" });
		expect(d.raw.messages.filter(message => message.type === "refused")).toEqual([]);
	});

	it("ends no hold, and keeps its stored owner for the next process, when a check under way as the process begins to stop finds the owner's sign-in gone", async () => {
		let d = await deploy(OFFER, { revalidateEveryMs: 5 });
		let { channels } = d.linked.storage;
		let channelId = d.linked.channel.id;
		let before = (await channels.readAgent(channelId, new Date()))?.agent;
		expect(before?.ownerSessionId).toBeDefined();
		let read = channels.readAgent.bind(channels);
		let reading = Promise.withResolvers<void>();
		let gate = Promise.withResolvers<void>();
		let held = false;
		let reads = spyOn(channels, "readAgent").mockImplementation(async (...args) => {
			if (!held) {
				held = true;
				reading.resolve();
				await gate.promise;
			}
			return await read(...args);
		});
		cleanups.push(() => reads.mockRestore());
		await reading.promise;
		d.first.attachments.shutdown();
		// The process stopped refreshing sign-ins as it began to stop: the owner's reads as gone.
		let resolve = spyOn(d.linked.auth.sessions, "resolve").mockResolvedValue(undefined);
		gate.resolve();
		await Bun.sleep(30);
		resolve.mockRestore();
		reads.mockRestore();
		expect(d.raw.messages.filter(message => message.type === "refused")).toEqual([]);
		let after = (await channels.readAgent(channelId, new Date()))?.agent;
		expect(after?.ownerSessionId).toBe(before!.ownerSessionId);
		expect(after?.generation).toBe(before!.generation);

		expect((await cut(d)).handed).toBe(true);
		expect(await d.raw.closed).toEqual({ code: 1012, reason: "server restarting" });
		let next = await takeOver(d);
		await next.browserReturns();
		let back = await resume(d, next);
		expect((await back.next("resumed")).turns).toEqual([
			{ session: d.session, turn: d.turn, after: 4 },
		]);
	});
});

describe("a process that is stopping", () => {
	it("answers no resume that names a turn it holds, so the client keeps it for the next process", async () => {
		let d = await deploy();
		await cut(d);
		let next = await takeOver(d);
		await next.browserReturns();
		next.attachments.shutdown();
		let back = await resume(d, next);
		await Bun.sleep(200);
		expect(back.messages.some(message => message.type === "resumed")).toBe(false);
	});
});

describe("a client without turn-handover", () => {
	it("has its turn cut off at a restart with a notice, as before, and is never sent a hand-over", async () => {
		let d = await deploy("decision-option-previews, resumable-sessions, restart-notice");
		expect(d.attached.features).not.toContain("turn-handover");
		let { handed } = await cut(d);
		expect(handed).toBe(false);
		expect(d.raw.messages.some(message => message.type === "turn-handover")).toBe(false);
		expect(said(d.first.context).at(-1)).toBe(Chat.RESTART_INTERRUPTED);
		let [row] = await d.linked.storage.plannerHolds.list();
		expect(row?.sessions.some(session => session.turn) ?? false).toBe(false);
	});

	it("is not offered turn-handover without resumable-sessions", async () => {
		let linked = await linkAuth();
		let server = linkServer(linked.auth);
		cleanups.push(server.stop);
		let raw = await rawLink(server.url, MEMBER_TOKEN, "turn-handover, restart-notice");
		raw.send({ type: "attach", version: 1, document: linked.channel.id });
		expect((await raw.next("attached")).features).toEqual(["restart-notice"]);
	});
});

describe("a turn's frames", () => {
	it("must be numbered on a link that offered turn-handover, and must not be on one that did not", async () => {
		for (
			let [offer, frame] of [
				[OFFER, { names: [] }],
				["resumable-sessions", { names: [], seq: 1 }],
			] as const
		) {
			let linked = await linkAuth(undefined, { persistent: true });
			let first = await startProcess(linked, "first");
			let raw = await rawLink(first.server.url, MEMBER_TOKEN, offer);
			raw.send({ type: "attach", version: 1, document: linked.channel.id });
			await raw.next("attached");
			raw.send({ type: "resume", sessions: [] });
			await raw.next("resumed");
			await first.send("@chopin write it");
			let start = await raw.next("start");
			raw.send({ type: "started", session: start.session });
			let turn = await raw.next("turn");
			raw.send({ type: "tools", session: start.session, turn: turn.turn, ...frame });
			expect(await raw.next("error")).toMatchObject({ code: "protocol" });
		}
	});
});

describe("a transcript a restart left mid-reply", () => {
	it("says the restart interrupted the reply, with every call it cut off, when nothing takes the turn back", () => {
		let chat = Chat.restore([
			{ id: "m1", author: { kind: "member", handle: "ana" }, text: "@chopin write it", ts: 1 },
			{
				id: "a1",
				author: { kind: "agent" },
				text: "Writing",
				ts: 2,
				streaming: true,
				tools: [{ id: "c1", name: "edit_plan", status: "running", args: "{}" }],
			},
		] as never);
		expect(chat.entries.map(entry => entry.text)).toEqual([
			"@chopin write it",
			"Writing",
			Chat.RESTART_INTERRUPTED,
		]);
		expect(chat.entries[1]!.streaming).toBeUndefined();
		expect(chat.entries[1]!.tools![0]).toMatchObject({
			status: "failed",
			result:
				"No result: a restart interrupted the turn before this call reported one. It may have "
				+ "been applied.",
		});
		expect(chat.entries[2]!.turnFailure).toMatchObject({ kind: "error" });
	});

	it("says nothing when no reply was left mid-way", () => {
		let chat = Chat.restore([
			{ id: "a1", author: { kind: "agent" }, text: "Done.", ts: 2 },
		] as never);
		expect(chat.entries.map(entry => entry.text)).toEqual(["Done."]);
	});
});

describe("a write a hand-over finds under way", () => {
	it("is let finish, never stopped half way, and what it truly came to goes with the turn", async () => {
		let gate = Promise.withResolvers<void>();
		let signals: AbortSignal[] = [];
		let d = await deploy(OFFER, {}, context => {
			context.orchestrate = async request => {
				if (request.signal) signals.push(request.signal);
				await gate.promise;
				return { ok: true, documents: [] } as never;
			};
		});
		d.client.call("call-orchestrate", "orchestrate", { operation: "list" });
		await until(() => signals.length === 1);
		d.first.attachments.shutdown();
		let handing = Chat.handOver(d.first.context.chat, 30_000);
		await Bun.sleep(100);
		expect(signals[0]!.aborted).toBe(false);
		expect(d.raw.messages.some(message => message.type === "turn-handover")).toBe(false);
		gate.resolve();
		expect(await handing).toBeDefined();
		await d.raw.next("turn-handover");
		let [row] = await cutRows(d);
		let decided = row!.sessions[0]!.turn!.decided.find(call => call.toolName === "orchestrate");
		expect(decided?.toolCallId).toBe("call-orchestrate");
		expect(decided?.isError).toBeUndefined();
		expect(JSON.parse(decided!.output as string)).toEqual({ ok: true, documents: [] });
	});
});

describe("a remote turn Chat cannot go on with", () => {
	it("is aborted on its client when its run fails before this process's harness takes it", async () => {
		let d = await deploy();
		await cut(d);
		let next = await takeOver(d);
		next.context.activeOwner = async () => {
			throw new Error("the owner's login is gone");
		};
		await next.browserReturns();
		let back = await resume(d, next);
		await back.next("resumed");
		expect(await back.next("abort")).toMatchObject({ session: d.session, turn: d.turn });
		await next.adopted;
		await until(() => !next.context.chat.busy);
		expect(next.context.chat.entries.at(-1)?.turnFailure).toBeDefined();
	});
});

describe("the reference client across a deploy", () => {
	it("keeps its turn running, takes it back from the next process, and the reply ends once, whole", async () => {
		let linked = await linkAuth(undefined, { persistent: true });
		let first = await startProcess(linked, "first");
		let gate = Promise.withResolvers<void>();
		let edited: unknown;
		let handlers: AgentHandlers = {
			async turn(turn: TurnContext) {
				turn.emit({ type: "text-start", id: "t1" });
				turn.emit({ type: "text-delta", id: "t1", delta: "Writing" });
				edited = await turn.callHostTool("edit_plan", {
					revision: first.plan.revision,
					operations: [{ op: "replace_root", source: "# Plan\n\nApplied once.\n" }],
				});
				// Still running when the deploy begins, and after the next process takes it back.
				await gate.promise;
				turn.emit({ type: "text-delta", id: "t1", delta: " more." });
				turn.emit({ type: "text-end", id: "t1" });
				finishTurn(turn);
			},
		};
		let client = await connectAgent({
			url: first.server.url,
			token: MEMBER_TOKEN,
			document: linked.channel.id,
			handlers,
			resumable: true,
		});
		expect(client.features).toContain("turn-handover");
		await first.send("@chopin write it");
		await until(() => edited !== undefined);
		expect(edited).toEqual({ output: expect.anything(), isError: false });
		expect((await cutProcess(linked, first)).handed).toBe(true);
		let held = await client.resumption;
		expect(held?.turns.size).toBe(1);

		let next = await takeOver({ linked });
		await next.browserReturns();
		let back = await connectAgent({
			url: next.server.url,
			token: MEMBER_TOKEN,
			document: linked.channel.id,
			handlers,
			resume: held!,
		});
		cleanups.push(() => back.detach());
		gate.resolve();
		await next.adopted;
		await until(() => !next.context.chat.busy);

		expect(Plan.source(next.plan).match(/Applied once\./g)).toHaveLength(1);
		let said = next.context.chat.entries.map(entry => entry.text);
		expect(said.filter(text => text.includes("Writing"))).toEqual(["Writing more."]);
		expect(said.some(text => /restart/i.test(text))).toBe(false);
	});
});

const ARMED = `${OFFER}, turn-reattach`;

/** A 1x1 PNG, as base64. */
const PNG =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

/** What an armed reply says when its row can't record how a write that ran, or may have, came out. */
const UNCERTAIN =
	"Chopin couldn't save how far this reply got, so it stopped the reply. A change it "
	+ "asked for may have been made. Check the document, then whoever sent the message can retry it.";

/**
 * A turn armed as it started, on a client that offered `turn-reattach`: the first process applied
 * a text frame, a write it applied and a read, and the turn goes on writing on the client.
 */
async function armed(
	firstOptions: Parameters<typeof startProcess>[2] = {},
	/** Sets the first process's hooks up before the turn starts. */
	prepare?: (context: Chat.Room) => void,
) {
	let linked = await linkAuth(undefined, { persistent: true });
	let first = await startProcess(linked, "first", firstOptions);
	prepare?.(first.context);
	let raw = await rawLink(first.server.url, MEMBER_TOKEN, ARMED);
	raw.send({ type: "attach", version: 1, document: linked.channel.id });
	await raw.next("attached");
	raw.send({ type: "resume", sessions: [] });
	await raw.next("resumed");
	expect(await first.send("@chopin write it")).toMatchObject({ kind: "chat:send" });
	let start = await raw.next("start");
	raw.send({ type: "started", session: start.session });
	let turn = await raw.next("turn");
	let session = start.session as string;
	let client = frames(raw, session, turn.turn, 1);
	return { linked, first, raw, session, turn: turn.turn as string, message: turn, client };
}

type Armed = Awaited<ReturnType<typeof armed>>;

/** The first frames of the armed turn, as its client sends them, again on `raw` after a takeover. */
async function write(raw: Raw, client: ReturnType<typeof frames>, revision: number) {
	client.tools();
	client.text("t1", "Writing");
	client.call("call-edit", "edit_plan", {
		revision,
		operations: [{ op: "replace_root", source: "# Plan\n\nApplied once.\n" }],
	});
	let edited = await result(raw, "call-edit");
	client.call("call-read", "read_plan", {});
	let read = await result(raw, "call-read");
	return { edited, read };
}

/** The process that takes over after the first was killed, and the client back on it. */
async function afterKill(a: Armed, killed?: () => void) {
	await a.first.kill();
	a.raw.socket.close();
	killed?.();
	// The test's processes share one runtime: the killed one's Chat lets its session go first.
	await until(() => !a.first.context.chat.busy);
	let next = await takeOver({ linked: a.linked });
	await next.browserReturns();
	let raw = await rawLink(next.server.url, MEMBER_TOKEN, ARMED);
	raw.send({ type: "attach", version: 1, document: a.linked.channel.id });
	await raw.next("attached");
	raw.send({
		type: "resume",
		sessions: [{ session: a.session, requests: [] }],
		turns: [{ session: a.session, turn: a.turn }],
	});
	return { next, raw, resumed: await raw.next("resumed") };
}

/** The process that takes over after the first was killed, its turn rebuilt and its client not back. */
async function rebuilt() {
	let a = await armed();
	await write(a.raw, a.client, a.first.plan.revision);
	let login = (await a.linked.storage.plannerHolds.get(a.linked.channel.id))!.ownerSessionId!;
	await a.first.kill();
	a.raw.socket.close();
	await until(() => !a.first.context.chat.busy);
	return { a, next: await takeOver(a), login };
}

describe("a remote turn armed as it started, whose process is killed", () => {
	it("is armed only once the document's hold row keeps it, with what the next process needs and no secret", async () => {
		let a = await armed();
		expect(a.message.reattachWithinMs).toBe(120_000);
		let row = await a.linked.storage.plannerHolds.get(a.linked.channel.id);
		let held = row?.sessions.find(session => session.id === a.session)?.turn;
		expect(held).toMatchObject({ id: a.turn, after: 0, armed: true, decided: [], hostIds: [] });
		expect(JSON.stringify(row)).not.toContain(MEMBER_TOKEN);
		expect(row?.handoverUntil).toBeUndefined();
	});

	it("is not armed when the hold row cannot be written, and runs as before", async () => {
		let a = await armed({ failHoldWrites: () => true });
		expect(a.message.reattachWithinMs).toBeUndefined();
		expect(await a.linked.storage.plannerHolds.get(a.linked.channel.id)).toBeUndefined();
	});

	it("is not armed for a client that did not offer turn-reattach", async () => {
		let linked = await linkAuth(undefined, { persistent: true });
		let first = await startProcess(linked, "first");
		let raw = await rawLink(first.server.url, MEMBER_TOKEN, OFFER);
		raw.send({ type: "attach", version: 1, document: linked.channel.id });
		await raw.next("attached");
		raw.send({ type: "resume", sessions: [] });
		await raw.next("resumed");
		await first.send("@chopin write it");
		let start = await raw.next("start");
		raw.send({ type: "started", session: start.session });
		expect((await raw.next("turn")).reattachWithinMs).toBeUndefined();
		expect(await linked.storage.plannerHolds.get(linked.channel.id)).toBeUndefined();
	});

	it("keeps each write's outcome before its client is told, drops out of the row once it ends, and then tells its client it has every frame", async () => {
		let a = await armed();
		let { edited } = await write(a.raw, a.client, a.first.plan.revision);
		expect(edited.isError).toBeUndefined();
		let row = await a.linked.storage.plannerHolds.get(a.linked.channel.id);
		let held = row?.sessions.find(session => session.id === a.session)?.turn;
		expect(held?.decided.map(call => call.toolCallId)).toEqual(["call-edit"]);
		expect(held?.pending).toBeUndefined();
		a.client.text("t1", " done.");
		a.client.finish();
		a.client.end();
		expect(await a.raw.next("turn-applied")).toEqual({
			type: "turn-applied",
			session: a.session,
			turn: a.turn,
			after: a.client.seq,
		});
		expect(await a.linked.storage.plannerHolds.get(a.linked.channel.id)).toBeUndefined();
		await until(() => !a.first.context.chat.busy);
	});

	it("stays in the row, its client told nothing, until Chat saved its end, so a process killed before then takes it back whole", async () => {
		let saving: Promise<void> | undefined;
		let a = await armed({ saving: () => saving });
		let before = a.first.plan.revision;
		await write(a.raw, a.client, before);
		let applied = a.first.plan.revision;
		let save = Promise.withResolvers<void>();
		saving = save.promise;
		a.client.text("t1", " done.");
		a.client.finish();
		a.client.end();
		await Bun.sleep(100);
		expect(a.raw.messages.some(message => message.type === "turn-applied")).toBe(false);
		let row = await a.linked.storage.plannerHolds.get(a.linked.channel.id);
		expect(row?.sessions.find(session => session.id === a.session)?.turn).toMatchObject({
			id: a.turn,
			armed: true,
		});
		// Killed before Chat saved the turn's end: that save never happens.
		let { next, raw, resumed } = await afterKill(
			a,
			() => save.reject(new Error("the database is not there")),
		);
		expect(resumed.turns).toEqual([{ session: a.session, turn: a.turn, after: 0 }]);
		let client = frames(raw, a.session, a.turn, 1);
		await write(raw, client, before);
		client.text("t1", " done.");
		client.finish();
		client.end();
		await next.adopted;
		await until(() => !next.context.chat.busy);
		expect(next.plan.revision).toBe(applied);
		expect(said(next.context).filter(text => text.includes("Writing"))).toEqual(["Writing done."]);
		expect(await raw.next("turn-applied")).toMatchObject({ turn: a.turn, after: client.seq });
		expect(await a.linked.storage.plannerHolds.get(a.linked.channel.id)).toBeUndefined();
	});

	it("is not taken back once Chat saved its end, though its process was killed before the row let it go: the reply stays whole", async () => {
		let a: Armed | undefined;
		let killed = Promise.withResolvers<void>();
		a = await armed({
			// Killed just after the save that holds the turn's end, before the row lets the turn go.
			saved: async () => {
				let ended = a?.first.context.chat.entries.some(entry =>
					(entry as { endedTurn?: string }).endedTurn === a!.turn
				);
				if (!a || !ended) return;
				await a.first.kill();
				killed.resolve();
			},
		});
		let before = a.first.plan.revision;
		await write(a.raw, a.client, before);
		let applied = a.first.plan.revision;
		a.client.text("t1", " done.");
		a.client.finish();
		a.client.end();
		await killed.promise;
		a.raw.socket.close();
		await until(() => !a!.first.context.chat.busy);
		expect(a.raw.messages.some(message => message.type === "turn-applied")).toBe(false);
		let row = await a.linked.storage.plannerHolds.get(a.linked.channel.id);
		expect(row?.sessions.find(session => session.id === a!.session)?.turn).toMatchObject({
			id: a.turn,
			armed: true,
		});

		let next = await takeOver(a);
		expect(handedTurn(a.linked.channel.id)).toBeUndefined();
		await next.browserReturns();
		let back = await resume(a, next);
		expect(await back.next("resumed")).toMatchObject({ turns: [] });
		expect(said(next.context).filter(text => text.includes("Writing"))).toEqual(["Writing done."]);
		expect(said(next.context).some(text => /restart|stopped/i.test(text))).toBe(false);
		expect(next.plan.revision).toBe(applied);
		expect(next.context.chat.busy).toBe(false);
	});

	it("ends saying why, with Retry, when it is not taken back though nothing of its reply was saved", async () => {
		let a: Armed | undefined;
		let recorded = Promise.withResolvers<void>();
		a = await armed({
			// The row records that the write began, and the process is killed before anything else.
			holdWrite: async hold => {
				if (!hold.sessions.some(session => session.turn?.pending?.includes("call-edit"))) return;
				await a!.linked.storage.plannerHolds.put(a!.first.lease, hold);
				recorded.resolve();
				await new Promise(() => {});
			},
		});
		a.client.tools();
		a.client.call("call-edit", "edit_plan", {
			revision: a.first.plan.revision,
			operations: [{ op: "replace_root", source: "# Plan\n\nApplied once.\n" }],
		});
		await recorded.promise;
		await a.first.kill();
		a.raw.socket.close();
		let next = await takeOver(a);
		expect(said(next.context)).toEqual(["write it"]);
		await next.browserReturns();
		// Its client comes back without the turn.
		let back = await resume(a, next, []);
		expect(await back.next("resumed")).toMatchObject({ turns: [] });
		await next.adopted;
		await until(() => !next.context.chat.busy);
		expect(said(next.context).at(-1)).toContain("came back without it");
		expect(next.context.chat.entries.at(-1)?.turnFailure).toMatchObject({ kind: "error" });
	});

	it("lets go of its message's place in line with the notice, when nobody takes it back", async () => {
		let a = await armed();
		await write(a.raw, a.client, a.first.plan.revision);
		let asked = a.first.context.chat.entries.find(entry => entry.text === "write it")!.id;
		await a.first.kill();
		a.raw.socket.close();
		await until(() => !a.first.context.chat.busy);
		let next = await takeOver(a);
		await next.browserReturns();
		let back = await resume(a, next, []);
		expect(await back.next("resumed")).toMatchObject({ turns: [] });
		await next.adopted;
		await until(() => !next.context.chat.busy);
		let notices = said(next.context).filter(text => text.includes("came back without it"));
		expect(notices).toHaveLength(1);
		await until(async () =>
			!(await a.linked.storage.chatQueue.list(a.linked.channel.id)).some(row =>
				row.entryId === asked
			)
		);
		// A later restart finds the message answered: it says nothing more of it, and runs nothing again.
		await next.kill();
		back.socket.close();
		await until(() => !next.context.chat.busy);
		let third = await takeOver(a, { name: "third" });
		await until(() => !third.context.chat.busy);
		expect(said(third.context)).toEqual(said(next.context));
	});

	for (
		let [kind, legacy] of [
			[
				"answers a thread's message copied into Chat",
				(chat: Record<string, any>, mirrored: string) => {
					chat.request = { ...chat.request, entryId: mirrored };
				},
			],
			[
				"answers no message, and doesn't say it is the document's",
				(chat: Record<string, any>) => {
					delete chat.request;
					delete chat.rebuild.documentChat;
				},
			],
		] as const
	) {
		it(`is not taken back from a hold an earlier release kept, whose turn ${kind}`, async () => {
			let a = await armed();
			// A thread's message sent with Also send to Chat, which Chat holds a copy of.
			let context = Threads.bindTopLevel(a.first.context);
			let socket = {
				data: { handle: "member", principalId: "U_member" },
				send() {},
			} as unknown as Socket;
			let root = crypto.randomUUID();
			for (
				let [requestId, text, thread] of [[root, "The rollout.", undefined], [
					crypto.randomUUID(),
					"Agreed.",
					root,
				]]
			) {
				await Threads.sendMessage(context, socket, {
					kind: "chat:send",
					rid: crypto.randomUUID(),
					requestId,
					text,
					to: "room",
					...(thread ? { thread, alsoToChat: true } : {}),
					ts: 0,
				} as never);
			}
			await until(() => a.first.context.chat.entries.some(entry => entry.fromThread === root));
			let mirrored = a.first.context.chat.entries.find(entry => entry.fromThread === root)!.id;
			await write(a.raw, a.client, a.first.plan.revision);
			await a.first.kill();
			a.raw.socket.close();
			await until(() => !a.first.context.chat.busy);
			// What an earlier release, which armed a thread's turn too, would have kept of it.
			let { storage } = a.linked;
			let row = (await storage.plannerHolds.get(a.linked.channel.id))!;
			let held = row.sessions.find(session => session.id === a.session)!.turn!;
			legacy(held.chat as Record<string, any>, mirrored);
			let lease = (await storage.leases.acquire("chopin:writer", "earlier", 60_000))! as Lease;
			await storage.plannerHolds.put(lease, row);
			await storage.leases.release(lease);

			let next = await takeOver(a);
			expect(handedTurn(a.linked.channel.id)?.state).not.toBe("waiting");
			await next.browserReturns();
			let back = await resume(a, next);
			expect(await back.next("resumed")).toMatchObject({ turns: [] });
			await until(() => !next.context.chat.busy);
			expect(said(next.context).filter(text => text.includes("Writing"))).toHaveLength(1);
		});
	}

	it("is not armed in a thread, whose turn only the thread could take back", async () => {
		let a = await armed();
		a.client.tools();
		a.client.text("t1", "Done.");
		a.client.finish();
		a.client.end();
		await until(() => !a.first.context.chat.busy);
		let context = Threads.bindTopLevel(a.first.context);
		let socket = {
			data: { handle: "member", principalId: "U_member" },
			send() {},
		} as unknown as Socket;
		let root = crypto.randomUUID();
		await Threads.sendMessage(context, socket, {
			kind: "chat:send",
			rid: "root",
			requestId: root,
			text: "The rollout.",
			to: "room",
			ts: 0,
		});
		await Threads.sendMessage(context, socket, {
			kind: "chat:send",
			rid: "asked",
			requestId: crypto.randomUUID(),
			text: "@chopin tighten it",
			to: "planner",
			thread: root,
			ts: 0,
		});
		let start = await a.raw.next("start");
		a.raw.send({ type: "started", session: start.session });
		let turn = await a.raw.next("turn");
		expect(turn.reattachWithinMs).toBeUndefined();
		let row = await a.linked.storage.plannerHolds.get(a.linked.channel.id);
		expect(row?.sessions.some(session => session.turn?.id === turn.turn)).not.toBe(true);
	});

	it("is not taken back once Chat saved the end of a turn no message asked for that wrote nothing", async () => {
		let a: Armed | undefined;
		let ended = false;
		let killed = Promise.withResolvers<void>();
		a = await armed({
			// Killed just after the save that holds the instruction turn's end, before the row lets it go.
			saved: async () => {
				// Its client ended it, and Chat has let it go: the save that holds its end.
				if (!a || !ended || a.first.context.chat.armed) return;
				ended = false;
				await a.first.kill();
				killed.resolve();
			},
		});
		// The person's own turn ends first, as any reply does.
		a.client.tools();
		a.client.text("t1", "Done.");
		a.client.finish();
		a.client.end();
		await until(() => !a!.first.context.chat.busy);
		// Then a turn Chopin starts with no message of anyone's, which writes nothing.
		void Chat.instruct(a.first.context, "member", "Tidy the plan.", "", {
			payer: { userId: "U_member", handle: "member" },
		});
		let start = await a.raw.next("start");
		a.raw.send({ type: "started", session: start.session });
		let turn = await a.raw.next("turn");
		expect(turn.reattachWithinMs).toBe(120_000);
		let quiet = frames(a.raw, start.session, turn.turn, 1);
		quiet.finish();
		ended = true;
		quiet.end();
		await killed.promise;
		a.raw.socket.close();
		await until(() => !a!.first.context.chat.busy);
		let before = said(a.first.context);

		let next = await takeOver(a);
		expect(handedTurn(a.linked.channel.id)).toBeUndefined();
		await next.browserReturns();
		await until(() => !next.context.chat.busy);
		expect(said(next.context)).toEqual(before);
	});

	it("ends saying why, without Retry, when a turn no message asked for is not taken back before it wrote anything", async () => {
		let a = await armed();
		a.client.tools();
		a.client.text("t1", "Done.");
		a.client.finish();
		a.client.end();
		await until(() => !a.first.context.chat.busy);
		// A turn Chopin starts with no message of anyone's, killed before it writes anything.
		void Chat.instruct(a.first.context, "member", "Tidy the plan.", "", {
			payer: { userId: "U_member", handle: "member" },
		});
		let start = await a.raw.next("start");
		a.raw.send({ type: "started", session: start.session });
		let turn = await a.raw.next("turn");
		expect(turn.reattachWithinMs).toBe(120_000);
		await a.first.kill();
		a.raw.socket.close();
		await until(() => !a.first.context.chat.busy);

		let next = await takeOver(a);
		expect(handedTurn(a.linked.channel.id)?.state).toBe("waiting");
		await next.browserReturns();
		// Its client comes back with the turn's session, without the turn.
		let back = await resume({ ...a, session: start.session as string }, next, []);
		expect(await back.next("resumed")).toMatchObject({ turns: [] });
		await next.adopted;
		await until(() => !next.context.chat.busy);
		expect(said(next.context).at(-1)).toContain("came back without it");
		let failure = next.context.chat.entries.at(-1)?.turnFailure;
		expect(failure).toMatchObject({ kind: "error" });
		expect(failure?.request).toBeUndefined();
	});

	it("ends as dropped when its link drops while its process runs on, kept for no client", async () => {
		let a = await armed();
		await write(a.raw, a.client, a.first.plan.revision);
		a.raw.socket.close(3000, "network failed");
		await until(() => !a.first.context.chat.busy);
		expect(said(a.first.context).at(-1)).toBe(
			"This session's machine disconnected during this reply. Whoever sent the message can retry it once the machine is back.",
		);
		expect(a.first.context.chat.entries.at(-1)?.turnFailure).toMatchObject({ kind: "dropped" });
		await until(async () =>
			(await a.linked.storage.plannerHolds.get(a.linked.channel.id)) === undefined
		);
	});

	it("is taken back by the next process from its first frame: each write answered as it came to, never run again, and the reply whole once", async () => {
		let a = await armed();
		let before = a.first.plan.revision;
		let first = await write(a.raw, a.client, before);
		let applied = a.first.plan.revision;
		a.client.text("t1", " and");
		let { next, raw, resumed } = await afterKill(a);
		expect(resumed.turns).toEqual([{ session: a.session, turn: a.turn, after: 0 }]);
		// The row no longer holds the turn the next process took, so no later process takes it twice;
		// it holds it again as it runs on there.
		let client = frames(raw, a.session, a.turn, 1);
		let again = await write(raw, client, before);
		expect(again.edited).toEqual(first.edited);
		expect(again.read.isError).toBeUndefined();
		client.text("t1", " and");
		client.text("t1", " more.");
		client.finish();
		client.end();
		await next.adopted;
		await until(() => !next.context.chat.busy);
		expect(next.plan.revision).toBe(applied);
		expect(Plan.source(next.plan).match(/Applied once\./g)).toHaveLength(1);
		expect(said(next.context).filter(text => text.includes("Writing"))).toEqual([
			"Writing and more.",
		]);
		expect(said(next.context).some(text => /restart|stopped/i.test(text))).toBe(false);
		expect(tools(next.context)).toEqual([["edit_plan", "done"], ["read_plan", "done"]]);
		await until(async () =>
			(await a.linked.storage.plannerHolds.get(a.linked.channel.id)) === undefined
		);
	});

	it("is handed over by the process that took it back when that one restarts, and the next goes on with it once, never from its armed record", async () => {
		let a = await armed();
		let before = a.first.plan.revision;
		await write(a.raw, a.client, before);
		let applied = a.first.plan.revision;
		let { next, raw } = await afterKill(a);
		let client = frames(raw, a.session, a.turn, 1);
		await write(raw, client, before);
		// The process that took it back restarts: the turn is handed over, not kept as armed.
		let { handed, rows } = await cutProcess(a.linked, next);
		expect(handed).toBeTruthy();
		expect(rows.flatMap(row => row.sessions.flatMap(session => session.turn ?? []))).toEqual([
			expect.objectContaining({ id: a.turn, after: 4 }),
		]);
		expect(rows[0]!.sessions[0]!.turn!.armed).toBeUndefined();
		await until(() => !next.context.chat.busy);

		let third = await takeOver({ linked: a.linked }, { name: "third" });
		await third.browserReturns();
		let back = await resume(a, third);
		expect((await back.next("resumed")).turns).toEqual([{
			session: a.session,
			turn: a.turn,
			after: 4,
		}]);
		expect((await result(back, "call-edit")).output).toContain('"ok": true');
		await result(back, "call-read");
		let rest = frames(back, a.session, a.turn, 5);
		rest.text("t1", " more.");
		rest.finish();
		rest.end();
		await third.adopted;
		await until(() => !third.context.chat.busy);
		expect(third.plan.revision).toBe(applied);
		expect(Plan.source(third.plan).match(/Applied once\./g)).toHaveLength(1);
		expect(said(third.context).filter(text => text.includes("Writing"))).toEqual(["Writing more."]);
		expect(said(third.context).some(text => /restart|stopped/i.test(text))).toBe(false);
		// Nothing of it is left for a later process to take back.
		expect(handedTurn(a.linked.channel.id)).toBeUndefined();
		await until(async () =>
			!(await a.linked.storage.plannerHolds.list()).some(row =>
				row.sessions.some(session => session.turn)
			)
		);
	});

	it("answers a write whose outcome was never kept as not known, and does not run it again", async () => {
		let edits = 0;
		let stuck = Promise.withResolvers<void>();
		let a = await armed({
			// The write's outcome never reaches storage before the process is killed.
			holdWrite: hold =>
				hold.sessions.some(session =>
						session.turn?.decided.some(call => call.toolCallId === "call-edit")
					)
					? stuck.promise
					: undefined,
		});
		let before = a.first.plan.revision;
		a.client.tools();
		a.client.text("t1", "Writing");
		a.client.call("call-edit", "edit_plan", {
			revision: before,
			operations: [{ op: "replace_root", source: "# Plan\n\nApplied once.\n" }],
		});
		await until(() => Plan.source(a.first.plan).includes("Applied once."));
		edits = a.first.plan.revision - before;
		let row = await a.linked.storage.plannerHolds.get(a.linked.channel.id);
		expect(row?.sessions.find(session => session.id === a.session)?.turn?.pending).toEqual([
			"call-edit",
		]);
		let { next, raw, resumed } = await afterKill(a, () => stuck.resolve());
		expect(resumed.turns).toEqual([{ session: a.session, turn: a.turn, after: 0 }]);
		let client = frames(raw, a.session, a.turn, 1);
		client.tools();
		client.text("t1", "Writing");
		client.call("call-edit", "edit_plan", {
			revision: before,
			operations: [{ op: "replace_root", source: "# Plan\n\nApplied once.\n" }],
		});
		let answer = await result(raw, "call-edit");
		expect(answer.isError).toBe(true);
		expect(JSON.stringify(answer.output)).toContain("isn't known");
		client.finish();
		client.end();
		await next.adopted;
		await until(() => !next.context.chat.busy);
		expect(next.plan.revision - before).toBe(edits);
		expect(tools(next.context)).toEqual([["edit_plan", "failed"]]);
	});

	it("stops, running nothing and answering nothing, when its row can't record that a write began", async () => {
		let failing = false;
		let a = await armed({ failHoldWrites: () => failing });
		let before = a.first.plan.revision;
		failing = true;
		a.client.tools();
		a.client.text("t1", "Writing");
		a.client.call("call-edit", "edit_plan", {
			revision: before,
			operations: [{ op: "replace_root", source: "# Plan\n\nApplied once.\n" }],
		});
		expect(await a.raw.next("abort")).toMatchObject({ session: a.session, turn: a.turn });
		await Bun.sleep(50);
		expect(a.raw.messages.some(message => message.type === "host-tool-result")).toBe(false);
		expect(a.first.plan.revision).toBe(before);
	});

	it("stops, running nothing, when its row doesn't record that a write began in time", async () => {
		let a = await armed({
			holdWrite: hold =>
				hold.sessions.some(session => session.turn?.pending?.includes("call-edit"))
					? Bun.sleep(2_500)
					: undefined,
		});
		let before = a.first.plan.revision;
		a.client.tools();
		a.client.call("call-edit", "edit_plan", {
			revision: before,
			operations: [{ op: "replace_root", source: "# Plan\n\nApplied once.\n" }],
		});
		expect(await a.raw.next("abort")).toMatchObject({ turn: a.turn });
		expect(a.raw.messages.some(message => message.type === "host-tool-result")).toBe(false);
		expect(a.first.plan.revision).toBe(before);
	});

	it("stops without telling its client how a write came out when its row can't record that, the write applied once", async () => {
		let a = await armed({
			holdWrite: hold =>
				hold.sessions.some(session =>
						session.turn?.decided.some(call => call.toolCallId === "call-edit")
					)
					? Promise.reject(new Error("the database is not there"))
					: undefined,
		});
		let before = a.first.plan.revision;
		a.client.tools();
		a.client.call("call-edit", "edit_plan", {
			revision: before,
			operations: [{ op: "replace_root", source: "# Plan\n\nApplied once.\n" }],
		});
		expect(await a.raw.next("abort")).toMatchObject({ turn: a.turn });
		expect(a.raw.messages.some(message => message.type === "host-tool-result")).toBe(false);
		expect(Plan.source(a.first.plan).match(/Applied once\./g)).toHaveLength(1);
	});

	it("says it stopped before its next change, and that its sender can retry it, when its row can't record that a write began", async () => {
		let failing = false;
		let a = await armed({ failHoldWrites: () => failing });
		let asked = a.first.context.chat.entries.find(entry => entry.text === "write it")!.id;
		failing = true;
		a.client.tools();
		a.client.call("call-edit", "edit_plan", {
			revision: a.first.plan.revision,
			operations: [{ op: "replace_root", source: "# Plan\n\nApplied once.\n" }],
		});
		await a.raw.next("abort");
		await until(() => !a.first.context.chat.busy);
		let last = a.first.context.chat.entries.at(-1)!;
		expect(last.text).toBe(
			"Chopin couldn't save how far this reply got, so it stopped the reply before its next change "
				+ "ran. Whoever sent the message can retry it.",
		);
		expect(last.turnFailure).toMatchObject({ kind: "error", request: asked });
	});

	it("says a change may have been made, to check the document, and that its sender can retry it, when its row can't record what a write came to", async () => {
		let a = await armed({
			holdWrite: hold =>
				hold.sessions.some(session =>
						session.turn?.decided.some(call => call.toolCallId === "call-edit")
					)
					? Promise.reject(new Error("the database is not there"))
					: undefined,
		});
		let asked = a.first.context.chat.entries.find(entry => entry.text === "write it")!.id;
		a.client.tools();
		a.client.call("call-edit", "edit_plan", {
			revision: a.first.plan.revision,
			operations: [{ op: "replace_root", source: "# Plan\n\nApplied once.\n" }],
		});
		await a.raw.next("abort");
		await until(() => !a.first.context.chat.busy);
		let last = a.first.context.chat.entries.at(-1)!;
		expect(last.text).toBe(UNCERTAIN);
		expect(last.turnFailure).toMatchObject({ kind: "error", request: asked });
	});

	it("says a change may have been made, and to check the document before a retry, when its row can't record how the next process answered a write the killed one began", async () => {
		let stuck = Promise.withResolvers<void>();
		let a = await armed({
			// The write's outcome never reaches storage before the process is killed.
			holdWrite: hold =>
				hold.sessions.some(session =>
						session.turn?.decided.some(call => call.toolCallId === "call-edit")
					)
					? stuck.promise
					: undefined,
		});
		let asked = a.first.context.chat.entries.find(entry => entry.text === "write it")!.id;
		let before = a.first.plan.revision;
		a.client.tools();
		a.client.call("call-edit", "edit_plan", {
			revision: before,
			operations: [{ op: "replace_root", source: "# Plan\n\nApplied once.\n" }],
		});
		await until(() => Plan.source(a.first.plan).includes("Applied once."));
		let failing = false;
		await a.first.kill();
		a.raw.socket.close();
		stuck.resolve();
		await until(() => !a.first.context.chat.busy);
		let next = await takeOver(a, { failHoldWrites: () => failing });
		await next.browserReturns();
		let raw = await resume(a, next, undefined, MEMBER_TOKEN, ARMED);
		expect((await raw.next("resumed")).turns).toEqual([{
			session: a.session,
			turn: a.turn,
			after: 0,
		}]);
		// The row can't record how the write the killed process began is answered.
		failing = true;
		let client = frames(raw, a.session, a.turn, 1);
		client.tools();
		client.call("call-edit", "edit_plan", {
			revision: before,
			operations: [{ op: "replace_root", source: "# Plan\n\nApplied once.\n" }],
		});
		await raw.next("abort");
		await next.adopted;
		await until(() => !next.context.chat.busy);
		let last = next.context.chat.entries.at(-1)!;
		expect(last.text).toBe(UNCERTAIN);
		expect(last.turnFailure).toMatchObject({ kind: "error", request: asked });
	});

	it("says nothing of a retry when a turn no message asked for stops because its row can't record that a write began", async () => {
		let a = await armed();
		a.client.tools();
		a.client.text("t1", "Done.");
		a.client.finish();
		a.client.end();
		await until(() => !a.first.context.chat.busy);
		void Chat.instruct(a.first.context, "member", "Tidy the plan.", "", {
			payer: { userId: "U_member", handle: "member" },
		});
		let start = await a.raw.next("start");
		a.raw.send({ type: "started", session: start.session });
		let turn = await a.raw.next("turn");
		expect(turn.reattachWithinMs).toBe(120_000);
		let tidy = frames(a.raw, start.session, turn.turn, 1);
		// The row can't be written from here on.
		spyOn(a.linked.storage.plannerHolds, "put").mockRejectedValue(
			new Error("the database is not there"),
		);
		tidy.tools();
		tidy.call("call-edit", "edit_plan", {
			revision: a.first.plan.revision,
			operations: [{ op: "replace_root", source: "# Plan\n\nApplied once.\n" }],
		});
		await a.raw.next("abort");
		await until(() => !a.first.context.chat.busy);
		let last = a.first.context.chat.entries.at(-1)!;
		expect(last.text).toBe(
			"Chopin couldn't save how far this reply got, so it stopped the reply before its next change "
				+ "ran.",
		);
		expect(last.turnFailure?.request).toBeUndefined();
	});

	for (
		let [ending, end] of [
			["a writer resets its Planner", (next: Process) => next.attachments.ownerReset(next.plan.id)],
			["its document is archived", (next: Process) => next.attachments.documentEnded(next.plan.id)],
			[
				"its person's sign-in ends",
				(next: Process, login: string) => next.attachments.sessionRevoked(login),
			],
		] as const
	) {
		it(`is not taken back when ${ending} after the next process rebuilt it and before its client returns`, async () => {
			let { a, next, login } = await rebuilt();
			let handed = handedTurn(a.linked.channel.id);
			expect(handed?.state).toBe("waiting");
			await end(next, login);
			expect(handed?.state).toBe("ended");
			await next.adopted;
			await until(() => !next.context.chat.busy);
			expect(said(next.context).at(-1)).toBe(Chat.RESTART_INTERRUPTED);
			await next.browserReturns();
			let back = await resume(a, next);
			expect(await back.next("resumed")).toMatchObject({ sessions: [], turns: [] });
		});
	}

	it("is not taken back, and its client is not let back in, when GitHub refuses its person after the next process rebuilt it", async () => {
		let { a, next, login } = await rebuilt();
		let handed = handedTurn(a.linked.channel.id);
		// As `main.ts` hears of a refusal: GitHub admits them no more, and their sign-ins end.
		spyOn(a.linked.auth.admission, "user").mockRejectedValue(new AdmissionDenied());
		await next.attachments.sessionRevoked(login);
		expect(handed?.state).toBe("ended");
		await expect(rawLink(next.server.url, MEMBER_TOKEN, ARMED)).rejects.toThrow();
		await next.adopted;
		await until(() => !next.context.chat.busy);
		expect(said(next.context).at(-1)).toBe(Chat.RESTART_INTERRUPTED);
	});

	it("is not given to another person's client while it waits, and its own client still takes it back", async () => {
		let { a, next } = await rebuilt();
		let rival = await rawLink(next.server.url, RIVAL_TOKEN, ARMED);
		rival.send({ type: "attach", version: 1, document: a.linked.channel.id });
		await rival.next("refused");
		expect(handedTurn(a.linked.channel.id)?.state).toBe("waiting");
		await next.browserReturns();
		let back = await resume(a, next);
		expect(await back.next("resumed")).toMatchObject({
			turns: [{ session: a.session, turn: a.turn, after: 0 }],
		});
	});

	it("is not taken back when its person is signed out everywhere while no process runs", async () => {
		let a = await armed();
		await write(a.raw, a.client, a.first.plan.revision);
		await a.first.kill();
		a.raw.socket.close();
		let { storage } = a.linked;
		let lease = (await storage.leases.acquire("chopin:writer", "sign-out", 60_000))! as Lease;
		await storage.sessions.deleteForUser("U_member", new Date(), lease);
		await storage.leases.release(lease);
		expect(await storage.plannerHolds.get(a.linked.channel.id)).toBeUndefined();
		let next = await takeOver({ linked: a.linked });
		expect(handedTurn(a.linked.channel.id)).toBeUndefined();
		await until(() => !next.context.chat.busy);
	});
});

describe("the reference client across a process that is killed", () => {
	it("keeps its armed turn running, takes it back from the next process, and the reply ends once, whole, its write applied once", async () => {
		let linked = await linkAuth(undefined, { persistent: true });
		let first = await startProcess(linked, "first");
		let gate = Promise.withResolvers<void>();
		let edited: unknown;
		let handlers: AgentHandlers = {
			async turn(turn: TurnContext) {
				turn.emit({ type: "text-start", id: "t1" });
				turn.emit({ type: "text-delta", id: "t1", delta: "Writing" });
				edited = await turn.callHostTool("edit_plan", {
					revision: first.plan.revision,
					operations: [{ op: "replace_root", source: "# Plan\n\nApplied once.\n" }],
				});
				// Still running when the process is killed, and after the next process takes it back.
				await gate.promise;
				turn.emit({ type: "text-delta", id: "t1", delta: " more." });
				turn.emit({ type: "text-end", id: "t1" });
				finishTurn(turn);
			},
		};
		let client = await connectAgent({
			url: first.server.url,
			token: MEMBER_TOKEN,
			document: linked.channel.id,
			handlers,
			resumable: true,
		});
		expect(client.features).toContain("turn-reattach");
		await first.send("@chopin write it");
		await until(() => edited !== undefined);
		expect(edited).toEqual({ output: expect.anything(), isError: false });
		let applied = first.plan.revision;
		// Killed: its sockets end with no close frame and no restart notice.
		await first.kill();
		for (let socket of first.server.sockets) socket.terminate();
		let held = await client.resumption;
		expect(held?.turns.size).toBe(1);
		await until(() => !first.context.chat.busy);

		let next = await takeOver({ linked });
		await next.browserReturns();
		let back = await connectAgent({
			url: next.server.url,
			token: MEMBER_TOKEN,
			document: linked.channel.id,
			handlers,
			resume: held!,
		});
		cleanups.push(() => back.detach());
		gate.resolve();
		await next.adopted;
		await until(() => !next.context.chat.busy);

		expect(next.plan.revision).toBe(applied);
		expect(Plan.source(next.plan).match(/Applied once\./g)).toHaveLength(1);
		let said = next.context.chat.entries.map(entry => entry.text);
		expect(said.filter(text => text.includes("Writing"))).toEqual(["Writing more."]);
		expect(said.some(text => /restart|stopped/i.test(text))).toBe(false);
	});
});

/** What the hold of the first process says once its drain has written it. */
async function cutRows(d: Deployed): Promise<PlannerLinkHold[]> {
	await d.first.attachments.keepHandedTurn(d.linked.channel.id);
	return await d.linked.storage.plannerHolds.list();
}

/** A document with nothing in its Chat yet, its Planner on a client that offered `turn-reattach`. */
async function armedLink() {
	let linked = await linkAuth(undefined, { persistent: true });
	let first = await startProcess(linked, "first");
	let raw = await rawLink(first.server.url, MEMBER_TOKEN, ARMED);
	raw.send({ type: "attach", version: 1, document: linked.channel.id });
	await raw.next("attached");
	raw.send({ type: "resume", sessions: [] });
	await raw.next("resumed");
	return { linked, first, raw };
}

/** A turn Chopin starts with no message of anyone's, armed as it starts. */
async function instructed(first: Process, raw: Raw) {
	void Chat.instruct(first.context, "member", "Tidy the plan.", "", {
		payer: { userId: "U_member", handle: "member" },
	});
	let start = await raw.next("start");
	raw.send({ type: "started", session: start.session });
	let turn = await raw.next("turn");
	expect(turn.reattachWithinMs).toBe(120_000);
	let session = start.session as string;
	return { session, turn: turn.turn as string, client: frames(raw, session, turn.turn, 1) };
}

/** `first` killed, and the process that takes over, with the client back naming `turns`. */
async function killedAndBack(
	linked: Linked,
	first: Process,
	raw: Raw,
	ran: { session: string; turn: string },
	turns: Array<{ session: string; turn: string }> = [{ session: ran.session, turn: ran.turn }],
) {
	await first.kill();
	raw.socket.close();
	await until(() => !first.context.chat.busy);
	let next = await takeOver({ linked });
	await next.browserReturns();
	let back = await resume({ linked, ...ran }, next, turns, MEMBER_TOKEN, ARMED);
	return { next, back, resumed: await back.next("resumed") };
}

/** Whether a hold row records that the turn's write `call-edit` began. */
function editBegan(hold: PlannerLinkHold): boolean {
	return hold.sessions.some(session => session.turn?.pending?.includes("call-edit"));
}

/** Says `text` in the document's Chat to the room, as `member`, saved as any message is. */
async function sayInRoom(context: Chat.Room, text: string) {
	await Chat.send(context, {
		data: { handle: "member", principalId: "U_member" },
		send() {},
	} as unknown as Socket, {
		kind: "chat:send",
		rid: crypto.randomUUID(),
		requestId: crypto.randomUUID(),
		to: "room",
		text,
		ts: 0,
	} as never);
}

/**
 * Each entry of the transcript as saved that marks the end of an armed turn, with the turn it marks:
 * read by the process that takes over once `first` is killed.
 */
async function savedEndMarks(linked: Linked, first: Process, raw: Raw) {
	await first.kill();
	raw.socket.close();
	await until(() => !first.context.chat.busy);
	let next = await takeOver({ linked }, { name: "reader" });
	return next.context.chat.entries.flatMap(entry => {
		let ended = (entry as { endedTurn?: string }).endedTurn;
		return ended ? [[entry.text, ended]] : [];
	});
}

describe("a remote turn armed as it started, a call of which a process refused as unavailable", () => {
	it("is answered the refusal, running nothing, by a process after a second kill that offers the call's tool", async () => {
		let a = await armed();
		// Killed before its client sent any of the turn.
		await a.first.kill();
		a.raw.socket.close();
		await until(() => !a.first.context.chat.busy);
		// The next process takes it back over a link that isn't offered the image tool.
		let next = await takeOver(a);
		await next.browserReturns();
		let raw = await resume(
			a,
			next,
			undefined,
			MEMBER_TOKEN,
			"resumable-sessions, restart-notice, turn-handover, turn-reattach",
		);
		expect((await raw.next("resumed")).turns).toEqual([{
			session: a.session,
			turn: a.turn,
			after: 0,
		}]);
		let image = { data: PNG, mimeType: "image/png", alt: "A diagram." };
		let client = frames(raw, a.session, a.turn, 1);
		client.tools();
		client.call("call-image", "upload_plan_image", image);
		let refused = await result(raw, "call-image");
		expect(refused).toMatchObject({ isError: true });
		expect(JSON.stringify(refused.output)).toContain("not available");
		// Killed in turn, before anything else of the turn was kept.
		await next.kill();
		raw.socket.close();
		await until(() => !next.context.chat.busy);

		let third = await takeOver({ linked: a.linked }, { name: "third" });
		await third.browserReturns();
		let back = await resume(a, third, undefined, MEMBER_TOKEN, ARMED);
		expect((await back.next("resumed")).turns).toEqual([{
			session: a.session,
			turn: a.turn,
			after: 0,
		}]);
		let again = frames(back, a.session, a.turn, 1);
		again.tools();
		again.call("call-image", "upload_plan_image", image);
		expect(await result(back, "call-image")).toEqual(refused);
		// Nothing was stored.
		let sha256 = createHash("sha256").update(Buffer.from(PNG, "base64")).digest("hex");
		expect(await a.linked.storage.images.channels(sha256)).toEqual([]);
	});

	it("stops, telling its client nothing of the refusal, when its row can't record that it refused a call", async () => {
		let failing = false;
		let a = await armed({ failHoldWrites: () => failing });
		failing = true;
		a.client.tools();
		a.client.call("call-nope", "no_such_tool", {});
		expect(await a.raw.next("abort")).toMatchObject({ session: a.session, turn: a.turn });
		await taken(a.raw, a.session);
		expect(
			a.raw.messages.some(message =>
				message.type === "host-tool-result" && message.toolCallId === "call-nope"
			),
		).toBe(false);
	});

	it("keeps in its row, under the call's own id, how it answered a write the killed process began, whose tool it doesn't offer", async () => {
		let stuck = Promise.withResolvers<void>();
		let a = await armed({
			// The write's outcome never reaches storage before the process is killed.
			holdWrite: hold =>
				hold.sessions.some(session =>
						session.turn?.decided.some(call => call.toolCallId === "call-image")
					)
					? stuck.promise
					: undefined,
		});
		let image = { data: PNG, mimeType: "image/png", alt: "A diagram." };
		a.client.tools();
		a.client.call("call-image", "upload_plan_image", image);
		let sha256 = createHash("sha256").update(Buffer.from(PNG, "base64")).digest("hex");
		await until(async () => (await a.linked.storage.images.channels(sha256)).length === 1);
		await a.first.kill();
		a.raw.socket.close();
		stuck.resolve();
		await until(() => !a.first.context.chat.busy);
		// The next process takes it back over a link that isn't offered the image tool.
		let next = await takeOver(a);
		await next.browserReturns();
		let raw = await resume(
			a,
			next,
			undefined,
			MEMBER_TOKEN,
			"resumable-sessions, restart-notice, turn-handover, turn-reattach",
		);
		await raw.next("resumed");
		let client = frames(raw, a.session, a.turn, 1);
		client.tools();
		client.call("call-image", "upload_plan_image", image);
		let unknown = await result(raw, "call-image");
		expect(JSON.stringify(unknown.output)).toContain("isn't known");
		let row = await a.linked.storage.plannerHolds.get(a.linked.channel.id);
		let held = row?.sessions.find(session => session.id === a.session)?.turn;
		expect(held?.decided).toEqual([{
			toolCallId: "call-image",
			call: "call-image",
			toolName: "upload_plan_image",
			output: unknown.output,
			isError: true,
		}]);
	});
});

describe("a remote turn a deploy hands over, never taken back after a kill", () => {
	it("keeps no writes as unasked in its row", async () => {
		let d = await deploy();
		let { rows } = await cut(d);
		let held = rows[0]!.sessions[0]!.turn!;
		expect(held.decided.map(call => call.toolCallId)).toEqual(["call-edit"]);
		expect(held.unasked).toBeUndefined();
		expect(held.hostIds).toEqual(["call-edit", "call-read"]);
	});
});

describe("what a remote turn armed as it started keeps, and how the next process takes it back", () => {
	it("keeps in its row the message it answers, who sent it and from which sign-in, whose turn it is, and nothing it ran yet", async () => {
		let a = await armed();
		let asked = a.first.context.chat.entries.find(entry => entry.text === "write it")!;
		let row = await a.linked.storage.plannerHolds.get(a.linked.channel.id);
		let held = row?.sessions.find(session => session.id === a.session)?.turn;
		// What the process that takes it back reads of it: whose turn it is and what it answers, that
		// it is written again from its first frame after the transcript's sequence then, and that it
		// has run nothing yet.
		expect(held as unknown).toMatchObject({
			id: a.turn,
			after: 0,
			armed: true,
			decided: [],
			rerun: [],
			hostIds: [],
			own: [],
			ownCalls: [],
			chat: {
				turn: { handle: "rival" },
				request: {
					entryId: asked.id,
					userId: "U_rival",
					claimantSessionId: a.linked.logins.get("rival")!,
				},
				answering: "rival",
				payer: { userId: "U_rival", handle: "rival" },
				captured: [],
				rebuild: { afterSeq: asked.seq, documentChat: true },
			},
		});
		expect(held?.pending).toBeUndefined();
	});

	it("is written again in place of the entries its killed process saved, browsers told which went, and every other entry stays", async () => {
		let a = await armed();
		a.client.tools();
		a.client.text("t1", "Done.");
		a.client.finish();
		a.client.end();
		await until(() => !a.first.context.chat.busy);
		// Then a turn no message asked for, sent right after that reply.
		let tidy = await instructed(a.first, a.raw);
		let done = a.first.context.chat.entries.find(entry => entry.text === "Done.")!;
		let row = await a.linked.storage.plannerHolds.get(a.linked.channel.id);
		expect(row?.sessions.find(session => session.id === tidy.session)?.turn?.chat).toMatchObject({
			rebuild: { afterSeq: done.seq },
		});
		let before = a.first.plan.revision;
		await write(a.raw, tidy.client, before);
		// Someone says something in the room while it runs, saved before the process is killed.
		await sayInRoom(a.first.context, "Looks good.");
		await a.first.context.persist();
		let wrote = a.first.context.chat.entries.filter(entry => entry.text.startsWith("Writing"));
		expect(wrote).toHaveLength(1);
		let { next, back, resumed } = await killedAndBack(a.linked, a.first, a.raw, tidy);
		expect(resumed.turns).toEqual([{ session: tidy.session, turn: tidy.turn, after: 0 }]);
		let client = frames(back, tidy.session, tidy.turn, 1);
		await write(back, client, before);
		client.text("t1", " more.");
		client.finish();
		client.end();
		await next.adopted;
		await until(() => !next.context.chat.busy);
		expect(said(next.context)).toEqual(["write it", "Done.", "Looks good.", "Writing more."]);
		expect(next.events.filter(event => event.kind === "chat:removed")).toEqual([
			{ kind: "chat:removed", ts: expect.any(Number), ids: wrote.map(entry => entry.id) },
		]);
	});

	it("tells browsers nothing went when its killed process saved nothing of its reply", async () => {
		let a = await armed();
		a.client.tools();
		let { next, raw } = await afterKill(a);
		let client = frames(raw, a.session, a.turn, 1);
		client.tools();
		client.text("t1", "Done.");
		client.finish();
		client.end();
		await next.adopted;
		await until(() => !next.context.chat.busy);
		expect(said(next.context)).toEqual(["write it", "Done."]);
		expect(next.events.some(event => event.kind === "chat:removed")).toBe(false);
	});

	it("ends saying nothing when a turn no message asked for, in a Chat with nothing in it, is not taken back", async () => {
		let { linked, first, raw } = await armedLink();
		let tidy = await instructed(first, raw);
		let { next, resumed } = await killedAndBack(linked, first, raw, tidy, []);
		expect(resumed.turns).toEqual([]);
		await next.adopted;
		await until(() => !next.context.chat.busy);
		expect(said(next.context)).toEqual([]);
	});

	it("is not taken back, and the next process still opens its document, when the message it answers isn't in the saved transcript", async () => {
		let a = await armed();
		await write(a.raw, a.client, a.first.plan.revision);
		await a.first.kill();
		a.raw.socket.close();
		await until(() => !a.first.context.chat.busy);
		let { storage } = a.linked;
		let row = (await storage.plannerHolds.get(a.linked.channel.id))!;
		let held = row.sessions.find(session => session.id === a.session)!.turn!;
		let chat = held.chat as { request: { entryId: string } };
		chat.request = { ...chat.request, entryId: crypto.randomUUID() };
		let lease = (await storage.leases.acquire("chopin:writer", "earlier", 60_000))! as Lease;
		await storage.plannerHolds.put(lease, row);
		await storage.leases.release(lease);

		let next = await takeOver(a);
		expect(handedTurn(a.linked.channel.id)?.state).not.toBe("waiting");
		await next.browserReturns();
		let back = await resume(a, next);
		expect(await back.next("resumed")).toMatchObject({ turns: [] });
	});

	it("is not armed for an instruction whose caller waits on how it ends", async () => {
		let { first, raw } = await armedLink();
		void Chat.instruct(first.context, "member", "Tidy the plan.", "", {
			payer: { userId: "U_member", handle: "member" },
			signal: new AbortController().signal,
		});
		let start = await raw.next("start");
		raw.send({ type: "started", session: start.session });
		expect((await raw.next("turn")).reattachWithinMs).toBeUndefined();
	});

	it("keeps the Decisions it opened with it", async () => {
		let a = await armed();
		let { edited } = await write(a.raw, a.client, a.first.plan.revision);
		let drafted = JSON.parse(String(edited.output)) as {
			revision: number;
			blocks: Array<{ index: number; digest: string }>;
		};
		a.client.call("call-decide", "open_decisions", {
			revision: drafted.revision,
			questions: [{
				key: "pick_store_db",
				header: "Storage",
				question: "Which store?",
				response: "text",
				options: [],
				multiple: false,
				blocks: [{ index: drafted.blocks[1]!.index, digest: drafted.blocks[1]!.digest }],
			}],
		});
		let opened = await result(a.raw, "call-decide");
		let ids = (JSON.parse(String(opened.output)) as { decisions: Array<{ id: string }> }).decisions
			.map(decision => decision.id);
		expect(ids).toHaveLength(1);
		let row = await a.linked.storage.plannerHolds.get(a.linked.channel.id);
		let held = row?.sessions.find(session => session.id === a.session)?.turn;
		expect(held?.chat).toMatchObject({ captured: ids });
	});

	it("is not told it may be let go when its row can't be rewritten without it after Chat saved its end", async () => {
		let failing = false;
		let a: Armed | undefined;
		a = await armed({
			failHoldDeletes: () => failing,
			// The row can't be rewritten once Chat saved the turn's end.
			saved: async () => {
				let ended = a?.first.context.chat.entries.some(entry =>
					(entry as { endedTurn?: string }).endedTurn === a!.turn
				);
				if (ended) failing = true;
			},
		});
		a.client.tools();
		a.client.text("t1", "Done.");
		a.client.finish();
		a.client.end();
		await until(() => !a!.first.context.chat.busy);
		await Bun.sleep(100);
		expect(failing).toBe(true);
		expect(a.raw.messages.some(message => message.type === "turn-applied")).toBe(false);
	});

	it("is answered each write as its client asks for it again, and only then, once", async () => {
		let a = await armed();
		let before = a.first.plan.revision;
		await write(a.raw, a.client, before);
		let { next, raw } = await afterKill(a);
		// Nothing the server sent once it resumed is an answer: it answers a call for no turn only after.
		await taken(raw, a.session);
		expect(raw.messages.some(message => message.type === "host-tool-result")).toBe(false);
		let client = frames(raw, a.session, a.turn, 1);
		await write(raw, client, before);
		client.finish();
		client.end();
		await next.adopted;
		await until(() => !next.context.chat.busy);
		expect(raw.messages.filter(message => message.type === "host-tool-result")).toEqual([]);
	});

	it("applies what its client sends while a write waits for its row to say it began, in order, once it does", async () => {
		let entered = Promise.withResolvers<void>();
		let gate = Promise.withResolvers<void>();
		let a = await armed({
			holdWrite: async hold => {
				if (!hold.sessions.some(session => session.turn?.pending?.includes("call-edit"))) return;
				entered.resolve();
				await gate.promise;
			},
		});
		a.client.tools();
		a.client.text("t1", "Writing");
		a.client.call("call-edit", "edit_plan", {
			revision: a.first.plan.revision,
			operations: [{ op: "replace_root", source: "# Plan\n\nApplied once.\n" }],
		});
		a.client.call("call-read", "read_plan", {});
		await entered.promise;
		// The read has reached the server too, while the row that lets the write run is written.
		await taken(a.raw, a.session);
		expect(tools(a.first.context)).toEqual([]);
		gate.resolve();
		expect((await result(a.raw, "call-edit")).isError).toBeUndefined();
		expect((await result(a.raw, "call-read")).output).toContain("Applied once.");
		expect(tools(a.first.context)).toEqual([["edit_plan", "done"], ["read_plan", "done"]]);
	});

	it("answers a write whose outcome was never kept as not known after a second kill too, never running it", async () => {
		let stuck = Promise.withResolvers<void>();
		let a = await armed({
			holdWrite: hold =>
				hold.sessions.some(session =>
						session.turn?.decided.some(call => call.toolCallId === "call-edit")
					)
					? stuck.promise
					: undefined,
		});
		let before = a.first.plan.revision;
		a.client.tools();
		a.client.call("call-edit", "edit_plan", {
			revision: before,
			operations: [{ op: "replace_root", source: "# Plan\n\nApplied once.\n" }],
		});
		await until(() => Plan.source(a.first.plan).includes("Applied once."));
		let applied = a.first.plan.revision;
		let { next, raw } = await afterKill(a, () => stuck.resolve());
		let client = frames(raw, a.session, a.turn, 1);
		client.tools();
		client.call("call-edit", "edit_plan", {
			revision: before,
			operations: [{ op: "replace_root", source: "# Plan\n\nApplied once.\n" }],
		});
		let unknown = await result(raw, "call-edit");
		expect(unknown).toMatchObject({ isError: true });
		// Killed again once its row says how the write was answered.
		await next.kill();
		raw.socket.close();
		await until(() => !next.context.chat.busy);
		let third = await takeOver(a, { name: "third" });
		await third.browserReturns();
		let back = await resume(a, third, undefined, MEMBER_TOKEN, ARMED);
		expect((await back.next("resumed")).turns).toEqual([{
			session: a.session,
			turn: a.turn,
			after: 0,
		}]);
		let again = frames(back, a.session, a.turn, 1);
		again.tools();
		again.call("call-edit", "edit_plan", {
			revision: before,
			operations: [{ op: "replace_root", source: "# Plan\n\nApplied once.\n" }],
		});
		expect(await result(back, "call-edit")).toEqual(unknown);
		again.finish();
		again.end();
		await third.adopted;
		await until(() => !third.context.chat.busy);
		expect(third.plan.revision).toBe(applied);
	});

	it("is not told it may be let go when it fails", async () => {
		let a = await armed();
		a.client.tools();
		// A frame it skipped fails the turn.
		a.client.again(5, {
			type: "part",
			session: a.session,
			turn: a.turn,
			part: { type: "text-delta", id: "t1", delta: "x" },
		});
		await a.raw.next("abort");
		await until(() => !a.first.context.chat.busy);
		await until(async () =>
			(await a.linked.storage.plannerHolds.get(a.linked.channel.id)) === undefined
		);
		await Bun.sleep(100);
		expect(a.raw.messages.some(message => message.type === "turn-applied")).toBe(false);
	});

	it("is not told it may be let go when it wasn't armed", async () => {
		let failing = true;
		let a = await armed({ failHoldWrites: () => failing });
		expect(a.message.reattachWithinMs).toBeUndefined();
		failing = false;
		a.client.tools();
		a.client.text("t1", "Done.");
		a.client.finish();
		a.client.end();
		await until(() => !a.first.context.chat.busy);
		await Bun.sleep(100);
		expect(a.raw.messages.some(message => message.type === "turn-applied")).toBe(false);
	});

	it("tells its client a write's outcome isn't known only once its row says so, after a kill", async () => {
		let stuck = Promise.withResolvers<void>();
		let a = await armed({
			holdWrite: hold =>
				hold.sessions.some(session =>
						session.turn?.decided.some(call => call.toolCallId === "call-edit")
					)
					? stuck.promise
					: undefined,
		});
		let before = a.first.plan.revision;
		a.client.tools();
		a.client.call("call-edit", "edit_plan", {
			revision: before,
			operations: [{ op: "replace_root", source: "# Plan\n\nApplied once.\n" }],
		});
		await until(() => Plan.source(a.first.plan).includes("Applied once."));
		await a.first.kill();
		a.raw.socket.close();
		stuck.resolve();
		await until(() => !a.first.context.chat.busy);
		let entered = Promise.withResolvers<void>();
		let recorded = Promise.withResolvers<void>();
		let next = await takeOver(a, {
			holdWrite: async hold => {
				let answered = hold.sessions.some(session =>
					session.turn?.decided.some(call => call.toolCallId === "call-edit")
				);
				if (!answered) return;
				entered.resolve();
				await recorded.promise;
			},
		});
		await next.browserReturns();
		let raw = await resume(a, next, undefined, MEMBER_TOKEN, ARMED);
		await raw.next("resumed");
		let client = frames(raw, a.session, a.turn, 1);
		client.tools();
		client.call("call-edit", "edit_plan", {
			revision: before,
			operations: [{ op: "replace_root", source: "# Plan\n\nApplied once.\n" }],
		});
		// The row is being written with how the write is answered: the client hears nothing yet, as
		// what the server sent before it answers a call for no turn shows.
		await entered.promise;
		await taken(raw, a.session);
		expect(raw.messages.some(message => message.type === "host-tool-result")).toBe(false);
		recorded.resolve();
		expect(await result(raw, "call-edit")).toMatchObject({ isError: true });
	});

	it("is answered a write whose outcome was never kept as not known by a client that takes it back without turn-reattach", async () => {
		let stuck = Promise.withResolvers<void>();
		let a = await armed({
			holdWrite: hold =>
				hold.sessions.some(session =>
						session.turn?.decided.some(call => call.toolCallId === "call-edit")
					)
					? stuck.promise
					: undefined,
		});
		let before = a.first.plan.revision;
		a.client.tools();
		a.client.call("call-edit", "edit_plan", {
			revision: before,
			operations: [{ op: "replace_root", source: "# Plan\n\nApplied once.\n" }],
		});
		await until(() => Plan.source(a.first.plan).includes("Applied once."));
		let applied = a.first.plan.revision;
		await a.first.kill();
		a.raw.socket.close();
		stuck.resolve();
		await until(() => !a.first.context.chat.busy);
		let next = await takeOver(a);
		await next.browserReturns();
		let raw = await resume(a, next);
		expect((await raw.next("resumed")).turns).toEqual([{
			session: a.session,
			turn: a.turn,
			after: 0,
		}]);
		let client = frames(raw, a.session, a.turn, 1);
		client.tools();
		client.call("call-edit", "edit_plan", {
			revision: before,
			operations: [{ op: "replace_root", source: "# Plan\n\nApplied once.\n" }],
		});
		let answer = await result(raw, "call-edit");
		expect(answer.isError).toBe(true);
		expect(JSON.stringify(answer.output)).toContain("isn't known");
		client.finish();
		client.end();
		await next.adopted;
		await until(() => !next.context.chat.busy);
		expect(next.plan.revision).toBe(applied);
	});

	it("is handed on, to be written again from its first frame, when the process that took it back restarts before running it", async () => {
		let a = await armed();
		let before = a.first.plan.revision;
		await write(a.raw, a.client, before);
		let applied = a.first.plan.revision;
		await a.first.kill();
		a.raw.socket.close();
		await until(() => !a.first.context.chat.busy);
		// The next process takes it back, but restarts before its run begins.
		let found = Promise.withResolvers<Chat.Room["repository"] | undefined>();
		let next = await takeOver(a, { repository: () => found.promise });
		await next.browserReturns();
		let raw = await resume(a, next, undefined, MEMBER_TOKEN, ARMED);
		expect((await raw.next("resumed")).turns).toEqual([{
			session: a.session,
			turn: a.turn,
			after: 0,
		}]);
		// Its run, waiting for the document's repository, begins only once the turn was handed on.
		let { handed, rows } = await cutProcess(a.linked, next, {
			handed: () => found.resolve(undefined),
		});
		expect(handed).toBe(true);
		expect(rows.flatMap(row => row.sessions.flatMap(session => session.turn ?? []))).toEqual([
			expect.objectContaining({ id: a.turn, after: 0, armed: true }),
		]);
		await until(() => !next.context.chat.busy);

		let third = await takeOver({ linked: a.linked }, { name: "third" });
		await third.browserReturns();
		let back = await resume(a, third, undefined, MEMBER_TOKEN, ARMED);
		expect((await back.next("resumed")).turns).toEqual([{
			session: a.session,
			turn: a.turn,
			after: 0,
		}]);
		let client = frames(back, a.session, a.turn, 1);
		await write(back, client, before);
		client.text("t1", " done.");
		client.finish();
		client.end();
		await third.adopted;
		await until(() => !third.context.chat.busy);
		expect(third.plan.revision).toBe(applied);
		expect(Plan.source(third.plan).match(/Applied once\./g)).toHaveLength(1);
		expect(said(third.context).filter(text => text.includes("Writing"))).toEqual(["Writing done."]);
	});

	it("is let go from its row when its link closes before it is sent", async () => {
		let linked = await linkAuth(undefined, { persistent: true });
		let raw: Raw | undefined;
		let first: Process | undefined;
		first = await startProcess(linked, "first", {
			holdWrite: async hold => {
				if (!raw || !hold.sessions.some(session => session.turn?.armed)) return;
				// The client's link closes as the row is written to arm its turn.
				raw.socket.close();
				await until(() => [...first!.server.links].every(link => !link.attached));
			},
		});
		raw = await rawLink(first.server.url, MEMBER_TOKEN, ARMED);
		raw.send({ type: "attach", version: 1, document: linked.channel.id });
		await raw.next("attached");
		raw.send({ type: "resume", sessions: [] });
		await raw.next("resumed");
		await first.send("@chopin write it");
		let start = await raw.next("start");
		raw.send({ type: "started", session: start.session });
		await until(() => !first!.context.chat.busy);
		await until(async () =>
			(await linked.storage.plannerHolds.get(linked.channel.id)) === undefined
		);
		expect(raw.messages.some(message => message.type === "turn")).toBe(false);
	});

	it("is armed on a link that took over from its client's earlier link whose connection died unnoticed", async () => {
		let a = await armed();
		a.client.tools();
		a.client.text("t1", "Writing");
		// The client's connection died without the server noticing: it connects again and resumes.
		let back = await rawLink(a.first.server.url, MEMBER_TOKEN, ARMED);
		back.send({ type: "attach", version: 1, document: a.linked.channel.id });
		await back.next("attached");
		back.send({ type: "resume", sessions: [{ session: a.session, requests: [] }] });
		await back.next("resumed");
		expect(await a.first.send("@chopin tighten it")).toMatchObject({ kind: "chat:send" });
		let start = await back.next("start");
		back.send({ type: "started", session: start.session });
		expect((await back.next("turn")).reattachWithinMs).toBe(120_000);
	});

	it("is sent unarmed, and the row that would have armed it is let go once written, when that row is written too late", async () => {
		let entered = Promise.withResolvers<void>();
		let gate = Promise.withResolvers<void>();
		let written = Promise.withResolvers<void>();
		let a = await armed({
			holdWrite: async hold => {
				if (!hold.sessions.some(session => session.turn?.armed)) return;
				entered.resolve();
				await gate.promise;
			},
			holdWritten: hold => {
				if (hold.sessions.some(session => session.turn?.armed)) written.resolve();
			},
		});
		await entered.promise;
		// Sent without waiting any longer for the row, so its client won't keep it.
		expect(a.message.reattachWithinMs).toBeUndefined();
		gate.resolve();
		await written.promise;
		await until(async () =>
			(await a.linked.storage.plannerHolds.get(a.linked.channel.id)) === undefined
		);
	});

	it("is not armed where holds are kept in memory only, as no process could take it back", async () => {
		let a = await armed({ memoryHolds: true });
		expect(a.message.reattachWithinMs).toBeUndefined();
	});

	it("is not told it may be let go when its Chat closes under it, which saves nothing more", async () => {
		let a = await armed();
		a.client.tools();
		a.client.text("t1", "Writing");
		let closing = Chat.close(a.first.context.chat);
		await a.raw.next("abort");
		a.client.end("aborted");
		await closing;
		await Bun.sleep(100);
		expect(a.raw.messages.some(message => message.type === "turn-applied")).toBe(false);
	});

	it("never runs a write whose row says it began only after its link dropped", async () => {
		let entered = Promise.withResolvers<void>();
		let gate = Promise.withResolvers<void>();
		let written = Promise.withResolvers<void>();
		let a = await armed({
			holdWrite: async hold => {
				if (!editBegan(hold)) return;
				entered.resolve();
				await gate.promise;
			},
			holdWritten: hold => {
				if (editBegan(hold)) written.resolve();
			},
		});
		let before = a.first.plan.revision;
		a.client.tools();
		a.client.call("call-edit", "edit_plan", {
			revision: before,
			operations: [{ op: "replace_root", source: "# Plan\n\nApplied once.\n" }],
		});
		await entered.promise;
		a.raw.socket.close(3000, "network failed");
		await until(() => !a.first.context.chat.busy);
		gate.resolve();
		await written.promise;
		// The turn's end lets go of the row after it, once what the row's write let through is done.
		await until(async () =>
			(await a.linked.storage.plannerHolds.get(a.linked.channel.id)) === undefined
		);
		expect(a.first.plan.revision).toBe(before);
		expect(Plan.source(a.first.plan)).not.toContain("Applied once.");
	});

	it("is answered a write the killed process began only once, by the process it goes to next, when its answer's row lands as it is handed over", async () => {
		let stuck = Promise.withResolvers<void>();
		let a = await armed({
			holdWrite: hold =>
				hold.sessions.some(session =>
						session.turn?.decided.some(call => call.toolCallId === "call-edit")
					)
					? stuck.promise
					: undefined,
		});
		let before = a.first.plan.revision;
		let call = {
			revision: before,
			operations: [{ op: "replace_root", source: "# Plan\n\nApplied once.\n" }],
		};
		a.client.tools();
		a.client.call("call-edit", "edit_plan", call);
		await until(() => Plan.source(a.first.plan).includes("Applied once."));
		let applied = a.first.plan.revision;
		await a.first.kill();
		a.raw.socket.close();
		stuck.resolve();
		await until(() => !a.first.context.chat.busy);
		let entered = Promise.withResolvers<void>();
		let recorded = Promise.withResolvers<void>();
		let next = await takeOver(a, {
			holdWrite: async hold => {
				let answered = hold.sessions.some(session =>
					session.turn?.decided.some(call => call.toolCallId === "call-edit")
				);
				if (!answered) return;
				entered.resolve();
				await recorded.promise;
			},
		});
		await next.browserReturns();
		let raw = await resume(a, next, undefined, MEMBER_TOKEN, ARMED);
		await raw.next("resumed");
		let client = frames(raw, a.session, a.turn, 1);
		client.tools();
		client.call("call-edit", "edit_plan", call);
		// The row is being written with how the write is answered as the process restarts.
		await entered.promise;
		let cutting = cutProcess(a.linked, next);
		await until(() => next.context.chat.handingOver !== undefined);
		recorded.resolve();
		expect((await cutting).handed).toBe(true);
		await raw.next("turn-handover");
		expect(raw.messages.some(message => message.type === "host-tool-result")).toBe(false);
		await until(() => !next.context.chat.busy);

		// The process it goes to next answers it, once, and runs nothing again.
		let third = await takeOver({ linked: a.linked }, { name: "third" });
		await third.browserReturns();
		let back = await resume(a, third, undefined, MEMBER_TOKEN, ARMED);
		expect((await back.next("resumed")).turns).toEqual([{
			session: a.session,
			turn: a.turn,
			after: 2,
		}]);
		let answer = await result(back, "call-edit");
		expect(answer.isError).toBe(true);
		expect(JSON.stringify(answer.output)).toContain("isn't known");
		let rest = frames(back, a.session, a.turn, 3);
		// Sent again as a client that kept its frames does: taken once already, it is dropped.
		rest.again(2, {
			type: "host-tool-call",
			session: a.session,
			turn: a.turn,
			toolCallId: "call-edit",
			toolName: "edit_plan",
			input: JSON.stringify(call),
		});
		rest.finish();
		rest.end();
		await third.adopted;
		await until(() => !third.context.chat.busy);
		expect(back.messages.some(message => message.type === "host-tool-result")).toBe(false);
		expect(third.plan.revision).toBe(applied);
		expect(Plan.source(third.plan).match(/Applied once\./g)).toHaveLength(1);
	});

	it("marks its end, saved with its reply, on the message it answered", async () => {
		let a = await armed();
		a.client.tools();
		a.client.text("t1", "Done.");
		a.client.finish();
		a.client.end();
		await a.raw.next("turn-applied");
		expect(await a.first.send("@chopin tighten it")).toMatchObject({ kind: "chat:send" });
		let start = await a.raw.next("start");
		a.raw.send({ type: "started", session: start.session });
		let turn = await a.raw.next("turn");
		let client = frames(a.raw, start.session, turn.turn, 1);
		client.tools();
		client.text("t1", "Tightened.");
		client.finish();
		client.end();
		await a.raw.next("turn-applied");
		expect(await savedEndMarks(a.linked, a.first, a.raw)).toEqual([
			["write it", a.turn],
			["tighten it", turn.turn],
		]);
	});

	it("marks the end of a turn no message asked for on the last entry it wrote", async () => {
		let { linked, first, raw } = await armedLink();
		let tidy = await instructed(first, raw);
		tidy.client.tools();
		tidy.client.text("t1", "Tidied.");
		await until(() => said(first.context).includes("Tidied."));
		await sayInRoom(first.context, "Looks good.");
		tidy.client.finish();
		tidy.client.end();
		await raw.next("turn-applied");
		expect(said(first.context)).toEqual(["Tidied.", "Looks good."]);
		expect(await savedEndMarks(linked, first, raw)).toEqual([["Tidied.", tidy.turn]]);
	});

	it("marks the end of a turn no message asked for that wrote nothing on the transcript's last entry", async () => {
		let a = await armed();
		a.client.tools();
		a.client.text("t1", "Done.");
		a.client.finish();
		a.client.end();
		await a.raw.next("turn-applied");
		let tidy = await instructed(a.first, a.raw);
		tidy.client.tools();
		await sayInRoom(a.first.context, "Looks good.");
		tidy.client.finish();
		tidy.client.end();
		await a.raw.next("turn-applied");
		expect(await savedEndMarks(a.linked, a.first, a.raw)).toEqual([
			["write it", a.turn],
			["Looks good.", tidy.turn],
		]);
	});

	it("keeps its message's place in line when the notice that nobody took it back can't be saved", async () => {
		let a = await armed();
		await write(a.raw, a.client, a.first.plan.revision);
		let asked = a.first.context.chat.entries.find(entry => entry.text === "write it")!.id;
		await a.first.kill();
		a.raw.socket.close();
		await until(() => !a.first.context.chat.busy);
		let failing = false;
		let next = await takeOver(a, {
			saving: () => failing ? Promise.reject(new Error("the database is not there")) : undefined,
		});
		await next.browserReturns();
		failing = true;
		let back = await resume(a, next, []);
		expect(await back.next("resumed")).toMatchObject({ turns: [] });
		await next.adopted;
		expect(said(next.context).at(-1)).toContain("came back without it");
		await Bun.sleep(100);
		expect((await a.linked.storage.chatQueue.list(a.linked.channel.id)).map(row => row.entryId))
			.toEqual([asked]);
	});
});

describe("a remote turn a deploy handed over, taken back or not", () => {
	it("offers Retry of the message it answered when its client comes back without it", async () => {
		let d = await deploy();
		let asked = d.first.context.chat.entries.find(entry => entry.text === "write it")!.id;
		await cut(d);
		let next = await takeOver(d);
		await next.browserReturns();
		let back = await resume(d, next, []);
		expect(await back.next("resumed")).toMatchObject({ turns: [] });
		await next.adopted;
		expect(next.context.chat.entries.at(-1)?.turnFailure).toMatchObject({ request: asked });
	});
});

describe("a remote turn armed as it started, taken back after a kill and handed over again", () => {
	for (let sentAgain of [0, 1]) {
		it(`is answered each write the killed process made, never run again, when its taker restarts after its client sent ${sentAgain ? "part" : "none"} of the turn again`, async () => {
			// Each run of a write that no revision guards, in any process.
			let orchestrated = 0;
			let orchestrate = (context: Chat.Room) => {
				context.orchestrate = async () => {
					orchestrated++;
					return { ok: true, documents: [] } as never;
				};
			};
			let a = await armed({}, orchestrate);
			let before = a.first.plan.revision;
			let edit = {
				revision: before,
				operations: [{ op: "replace_root", source: "# Plan\n\nApplied once.\n" }],
			};
			a.client.tools();
			a.client.text("t1", "Writing");
			a.client.call("call-edit", "edit_plan", edit);
			let edited = await result(a.raw, "call-edit");
			a.client.call("call-orchestrate", "orchestrate", { operation: "list" });
			let listed = await result(a.raw, "call-orchestrate");
			expect(orchestrated).toBe(1);
			let applied = a.first.plan.revision;
			await a.first.kill();
			a.raw.socket.close();
			await until(() => !a.first.context.chat.busy);
			let rearmed = Promise.withResolvers<void>();
			let next = await takeOver(a, {
				holdWritten: hold => {
					if (hold.sessions.some(session => session.turn?.id === a.turn && session.turn.armed)) {
						rearmed.resolve();
					}
				},
			});
			orchestrate(next.context);
			await next.browserReturns();
			let raw = await resume(a, next, undefined, MEMBER_TOKEN, ARMED);
			expect((await raw.next("resumed")).turns).toEqual([{
				session: a.session,
				turn: a.turn,
				after: 0,
			}]);
			// Its harness took it back, and keeps it again.
			await rearmed.promise;
			let resent = frames(raw, a.session, a.turn, 1);
			if (sentAgain) {
				resent.tools();
				resent.text("t1", "Writing");
				resent.call("call-edit", "edit_plan", edit);
				expect(await result(raw, "call-edit")).toEqual(edited);
			}
			// The process restarts before its client sent the rest of the turn again.
			let { handed } = await cutProcess(a.linked, next);
			expect(handed).toBe(true);
			await until(() => !next.context.chat.busy);

			let third = await takeOver({ linked: a.linked }, { name: "third" });
			orchestrate(third.context);
			await third.browserReturns();
			let back = await resume(a, third, undefined, MEMBER_TOKEN, ARMED);
			let after = resent.seq;
			expect((await back.next("resumed")).turns).toEqual([{
				session: a.session,
				turn: a.turn,
				after,
			}]);
			// What its client already asked for here is answered again, as a hand-over's writes are; what
			// it hasn't asked for again, only once it does.
			await taken(back, a.session);
			let answered = back.messages.filter(message => message.type === "host-tool-result");
			expect(answered.map(message => message.toolCallId)).toEqual(sentAgain ? ["call-edit"] : []);
			back.messages.splice(0);
			let client = frames(back, a.session, a.turn, after + 1);
			if (!sentAgain) {
				client.tools();
				client.text("t1", "Writing");
				client.call("call-edit", "edit_plan", edit);
				expect(await result(back, "call-edit")).toEqual(edited);
			}
			client.call("call-orchestrate", "orchestrate", { operation: "list" });
			expect(await result(back, "call-orchestrate")).toEqual(listed);
			client.text("t1", " done.");
			client.finish();
			client.end();
			await third.adopted;
			await until(() => !third.context.chat.busy);
			// Each write answered once more at most, and none run again.
			expect(back.messages.filter(message => message.type === "host-tool-result")).toEqual([]);
			expect(orchestrated).toBe(1);
			expect(third.plan.revision).toBe(applied);
			expect(Plan.source(third.plan).match(/Applied once\./g)).toHaveLength(1);
			expect(said(third.context).filter(text => text.includes("Writing"))).toEqual([
				"Writing done.",
			]);
		});
	}

	it("answers a call its turn never offered once, as it came to, through a kill and a hand-over", async () => {
		let a = await armed();
		a.client.tools();
		a.client.call("call-nope", "no_such_tool", {});
		let refused = await result(a.raw, "call-nope");
		expect(refused.isError).toBe(true);
		// A write after it keeps the turn's row, with what that call came to.
		a.client.call("call-edit", "edit_plan", {
			revision: a.first.plan.revision,
			operations: [{ op: "replace_root", source: "# Plan\n\nApplied once.\n" }],
		});
		await result(a.raw, "call-edit");
		let row = await a.linked.storage.plannerHolds.get(a.linked.channel.id);
		expect(
			row?.sessions.find(session => session.id === a.session)?.turn?.decided.map(call =>
				call.toolCallId
			),
		).toEqual(["call-nope", "call-edit"]);
		await a.first.kill();
		a.raw.socket.close();
		await until(() => !a.first.context.chat.busy);
		let rearmed = Promise.withResolvers<void>();
		let next = await takeOver(a, {
			holdWritten: hold => {
				if (hold.sessions.some(session => session.turn?.id === a.turn && session.turn.armed)) {
					rearmed.resolve();
				}
			},
		});
		await next.browserReturns();
		let raw = await resume(a, next, undefined, MEMBER_TOKEN, ARMED);
		await raw.next("resumed");
		await rearmed.promise;
		let resent = frames(raw, a.session, a.turn, 1);
		resent.tools();
		resent.call("call-nope", "no_such_tool", {});
		expect(await result(raw, "call-nope")).toEqual(refused);
		let { handed } = await cutProcess(a.linked, next);
		expect(handed).toBe(true);
		await until(() => !next.context.chat.busy);

		let third = await takeOver({ linked: a.linked }, { name: "third" });
		await third.browserReturns();
		let back = await resume(a, third, undefined, MEMBER_TOKEN, ARMED);
		await back.next("resumed");
		await taken(back, a.session);
		// Its outcome is given again after the hand-over, once.
		expect(
			back.messages.filter(message =>
				message.type === "host-tool-result" && message.toolCallId === "call-nope"
			),
		).toEqual([refused]);
	});

	it("is stopped, running nothing again, by a process of an earlier release, which doesn't read what its client hadn't asked for again", async () => {
		let orchestrated = 0;
		let orchestrate = (context: Chat.Room) => {
			context.orchestrate = async () => {
				orchestrated++;
				return { ok: true, documents: [] } as never;
			};
		};
		let a = await armed({}, orchestrate);
		a.client.tools();
		a.client.call("call-orchestrate", "orchestrate", { operation: "list" });
		await result(a.raw, "call-orchestrate");
		expect(orchestrated).toBe(1);
		await a.first.kill();
		a.raw.socket.close();
		await until(() => !a.first.context.chat.busy);
		let rearmed = Promise.withResolvers<void>();
		let next = await takeOver(a, {
			holdWritten: hold => {
				if (hold.sessions.some(session => session.turn?.id === a.turn && session.turn.armed)) {
					rearmed.resolve();
				}
			},
		});
		orchestrate(next.context);
		await next.browserReturns();
		let raw = await resume(a, next, undefined, MEMBER_TOKEN, ARMED);
		await raw.next("resumed");
		await rearmed.promise;
		let { handed } = await cutProcess(a.linked, next);
		expect(handed).toBe(true);
		await until(() => !next.context.chat.busy);
		// What an earlier release reads of the row: no `unasked`.
		let { storage } = a.linked;
		let row = (await storage.plannerHolds.get(a.linked.channel.id))!;
		let held = row.sessions.find(session => session.id === a.session)!.turn!;
		expect(held.unasked).toEqual(["call-orchestrate"]);
		delete held.unasked;
		let lease = (await storage.leases.acquire("chopin:writer", "earlier", 60_000))! as Lease;
		await storage.plannerHolds.put(lease, row);
		await storage.leases.release(lease);

		let third = await takeOver({ linked: a.linked }, { name: "third" });
		orchestrate(third.context);
		await third.browserReturns();
		let back = await resume(a, third, undefined, MEMBER_TOKEN, ARMED);
		await back.next("resumed");
		let client = frames(back, a.session, a.turn, 1);
		client.tools();
		client.call("call-orchestrate", "orchestrate", { operation: "list" });
		expect(await back.next("abort")).toMatchObject({ session: a.session, turn: a.turn });
		await until(() => !third.context.chat.busy);
		expect(orchestrated).toBe(1);
	});

	for (let askedThird of [false, true]) {
		it(`is answered each write the killed process made once, through two hand-overs${askedThird ? ", the second after its client sent the write again" : " before its client sent the turn again"}`, async () => {
			let orchestrated = 0;
			let orchestrate = (context: Chat.Room) => {
				context.orchestrate = async () => {
					orchestrated++;
					return { ok: true, documents: [] } as never;
				};
			};
			let a = await armed({}, orchestrate);
			a.client.tools();
			a.client.call("call-orchestrate", "orchestrate", { operation: "list" });
			let listed = await result(a.raw, "call-orchestrate");
			await a.first.kill();
			a.raw.socket.close();
			await until(() => !a.first.context.chat.busy);
			// The next process takes it back, and restarts before its client sent any of it again.
			let rearmed = Promise.withResolvers<void>();
			let next = await takeOver(a, {
				holdWritten: hold => {
					if (hold.sessions.some(session => session.turn?.id === a.turn && session.turn.armed)) {
						rearmed.resolve();
					}
				},
			});
			orchestrate(next.context);
			await next.browserReturns();
			let raw = await resume(a, next, undefined, MEMBER_TOKEN, ARMED);
			await raw.next("resumed");
			await rearmed.promise;
			expect((await cutProcess(a.linked, next)).handed).toBe(true);
			await until(() => !next.context.chat.busy);
			// The one after it restarts too, its client having sent the write again, or not.
			let third = await takeOver({ linked: a.linked }, { name: "third" });
			orchestrate(third.context);
			await third.browserReturns();
			let again = await resume(a, third, undefined, MEMBER_TOKEN, ARMED);
			await again.next("resumed");
			let sent = frames(again, a.session, a.turn, 1);
			if (askedThird) {
				sent.tools();
				sent.call("call-orchestrate", "orchestrate", { operation: "list" });
				expect(await result(again, "call-orchestrate")).toEqual(listed);
			} else await taken(again, a.session);
			expect((await cutProcess(a.linked, third)).handed).toBe(true);
			await until(() => !third.context.chat.busy);

			let fourth = await takeOver({ linked: a.linked }, { name: "fourth" });
			orchestrate(fourth.context);
			await fourth.browserReturns();
			let back = await resume(a, fourth, undefined, MEMBER_TOKEN, ARMED);
			expect((await back.next("resumed")).turns).toEqual([{
				session: a.session,
				turn: a.turn,
				after: sent.seq,
			}]);
			// A write its client sent again is answered again after the hand-over, as a hand-over's
			// writes are; one it hasn't, only once it does.
			await taken(back, a.session);
			let replayed = back.messages.filter(message => message.type === "host-tool-result");
			expect(replayed.map(message => message.toolCallId)).toEqual(
				askedThird ? ["call-orchestrate"] : [],
			);
			back.messages.splice(0);
			if (!askedThird) {
				let client = frames(back, a.session, a.turn, 1);
				client.tools();
				client.call("call-orchestrate", "orchestrate", { operation: "list" });
				expect(await result(back, "call-orchestrate")).toEqual(listed);
			}
			await taken(back, a.session);
			expect(back.messages.some(message => message.type === "abort")).toBe(false);
			expect(orchestrated).toBe(1);
		});
	}
});

describe("a remote turn armed as it started on a pool machine's link, whose process is killed", () => {
	it("is kept in a row bound to the machine, and taken back by the next process when the machine comes back with its credential", async () => {
		let linked = await linkAuth(undefined, { persistent: true });
		let { storage, auth, channel } = linked;
		let leased = (await storage.leases.acquire("writer", "machines", 60_000))!;
		let machines = new Machines(storage, () => new Date(), {
			key: new Uint8Array(32).fill(7),
			lease: () => leased,
		});
		let planners = (sessions: Sessions) =>
			new MachinePlanners({
				machines,
				sessions,
				storage,
				lease: () => leased,
				machineMay: storedMachineMay(storage.machines),
				github: auth.github,
				config: auth.config,
			});
		// A pool machine leased as the document's runner for the member, as the line leases one.
		let { machine, token } = await machines.pairPool("member-laptop");
		let runner = {
			key: runnerKey(channel.id, "U_member"),
			document: channel.id,
			userId: "U_member",
		};
		expect(await storage.machines.lease(leased, machine.id, runner, new Date())).toBe(true);
		let first = await startProcess(linked, "first", { planners });
		let credential = await planners(linked.sessions).issue(
			await machines.authenticate(token),
			channel.id,
			"U_member",
		);
		let raw = await rawLink(first.server.url, credential.token, ARMED);
		raw.send({ type: "attach", version: 1, document: channel.id });
		await raw.next("attached");
		raw.send({ type: "resume", sessions: [] });
		await raw.next("resumed");
		let member = {
			data: { handle: "member", principalId: "U_member", sessionId: linked.logins.get("member") },
			send() {},
		} as unknown as Socket;
		await Chat.send(first.context, member, {
			kind: "chat:send",
			rid: crypto.randomUUID(),
			requestId: crypto.randomUUID(),
			to: "planner",
			text: "@chopin write it",
			ts: 0,
		} as never);
		let start = await raw.next("start");
		raw.send({ type: "started", session: start.session });
		let turn = await raw.next("turn");
		expect(turn.reattachWithinMs).toBe(120_000);
		let session = start.session as string;
		// Its row names the machine, whose credential the next process accepts, and no sign-in.
		let row = await storage.plannerHolds.get(channel.id);
		expect(row).toMatchObject({ machineId: machine.id, machine: "member-laptop" });
		expect(row?.ownerSessionId).toBeUndefined();
		expect(row?.sessions.find(held => held.id === session)?.turn).toMatchObject({
			id: turn.turn,
			armed: true,
		});
		let before = first.plan.revision;
		let client = frames(raw, session, turn.turn, 1);
		await write(raw, client, before);
		let applied = first.plan.revision;
		await first.kill();
		raw.socket.close();
		await until(() => !first.context.chat.busy);

		let next = await takeOver({ linked }, { planners });
		await next.browserReturns();
		let back = await rawLink(next.server.url, credential.token, ARMED);
		back.send({ type: "attach", version: 1, document: channel.id });
		await back.next("attached");
		back.send({
			type: "resume",
			sessions: [{ session, requests: [] }],
			turns: [{ session, turn: turn.turn }],
		});
		expect((await back.next("resumed")).turns).toEqual([{ session, turn: turn.turn, after: 0 }]);
		let again = frames(back, session, turn.turn, 1);
		await write(back, again, before);
		again.text("t1", " done.");
		again.finish();
		again.end();
		await next.adopted;
		await until(() => !next.context.chat.busy);
		expect(next.plan.revision).toBe(applied);
		expect(Plan.source(next.plan).match(/Applied once\./g)).toHaveLength(1);
		expect(said(next.context).filter(text => text.includes("Writing"))).toEqual(["Writing done."]);
	});
});

describe("a remote turn armed as it started, whose link drops as Chat saves its end", () => {
	it("is kept, with what Chat needs, in the row its dropped link leaves for a question it waits on", async () => {
		let saving: Promise<void> | undefined;
		let entered = Promise.withResolvers<void>();
		let a = await armed({
			saving: () => {
				if (!saving) return undefined;
				entered.resolve();
				return saving;
			},
		});
		await write(a.raw, a.client, a.first.plan.revision);
		// The Planner asks a question its session waits on.
		a.raw.send({
			type: "input-request",
			request: "ask-1",
			session: a.session,
			input: { method: "confirm", title: "Ship?", message: "Now." },
		});
		await until(() => a.first.attachments.waiting(a.linked.channel.id));
		// Chat's save of the turn's end doesn't finish before the process is killed.
		saving = new Promise(() => {});
		a.client.text("t1", " done.");
		a.client.finish();
		a.client.end();
		await entered.promise;
		// Its link drops meanwhile: the session is kept for its question, and the row written with it
		// holds the turn, whose end Chat hasn't saved, with Chat's part of it.
		a.raw.socket.close(3000, "network failed");
		let held = async () =>
			(await a.linked.storage.plannerHolds.get(a.linked.channel.id))?.sessions.find(session =>
				session.id === a.session
			);
		await until(async () => (await held())?.waiting.includes("ask-1") === true);
		expect((await held())?.turn).toMatchObject({
			id: a.turn,
			armed: true,
			chat: { turn: { handle: "rival" }, rebuild: { documentChat: true } },
		});
		// Killed with Chat's save still under way, as the row is written for.
		await a.first.kill();
	});
});

describe("a remote turn armed as it started for a message sent from a nested document", () => {
	it("keeps in its row which nested document its message was sent from", async () => {
		let { linked, first, raw } = await armedLink();
		let child = crypto.randomUUID();
		first.context.children = {
			resolve: async (id: string) => (id === child ? { id, title: "Rollout" } : undefined),
		} as never;
		await Chat.send(first.context, {
			data: { handle: "rival", principalId: "U_rival", sessionId: linked.logins.get("rival") },
			send() {},
		} as unknown as Socket, {
			kind: "chat:send",
			rid: crypto.randomUUID(),
			requestId: crypto.randomUUID(),
			to: "planner",
			text: "@chopin tighten it",
			focus: child,
			ts: 0,
		} as never);
		let start = await raw.next("start");
		raw.send({ type: "started", session: start.session });
		let turn = await raw.next("turn");
		expect(turn.reattachWithinMs).toBe(120_000);
		let row = await linked.storage.plannerHolds.get(linked.channel.id);
		let held = row?.sessions.find(session => session.id === start.session)?.turn;
		expect(held?.chat).toMatchObject({
			request: { focus: { channelId: child, title: "Rollout" } },
		});
	});
});
