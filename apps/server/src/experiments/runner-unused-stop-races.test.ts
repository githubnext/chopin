import { describe, expect, it } from "bun:test";
import { AGENT_FEATURES } from "@chopin/agent-link";
import { POOL_CHOICE } from "@chopin/protocol/connector";
import type { PlannerTurnId } from "../harness/remote/link";
import { poolServer } from "../testing/pool-runners";

type Env = Awaited<ReturnType<typeof poolServer>>;
const LINUX = "os:linux,arch:x64,size:8";
const IDLE_MS = 5 * 60_000;

/**
 * Holds the first call of `store[name]` made with `where` (a function name) on the call stack
 * until `release`, as a slow storage call would. `held` settles once a call waits there.
 */
function holdCall(
	store: any,
	name: string,
	where: string,
	matches: (args: unknown[]) => boolean = () => true,
) {
	let original = store[name].bind(store);
	let release!: () => void;
	let gate = new Promise<void>(resolve => {
		release = resolve;
	});
	let reached!: () => void;
	let held = new Promise<void>(resolve => {
		reached = resolve;
	});
	let armed = true;
	store[name] = async (...args: unknown[]) => {
		if (armed && matches(args) && (new Error().stack ?? "").includes(where)) {
			armed = false;
			reached();
			await gate;
		}
		return original(...args);
	};
	return { held, release, restore: () => (store[name] = original) };
}

async function attached(env: Env, label = "pool-1") {
	let doc = env.channel.id;
	let machine = await env.connectPool(label, LINUX);
	await env.runtime.plannerAsked(doc, "chat-send", "U_member");
	expect((await machine.poll([])).planners).toHaveLength(1);
	let link = await machine.backend(AGENT_FEATURES.portableIdle);
	await link.next("attached");
	await machine.poll([doc]);
	return { doc, machine, link };
}

async function withBuild(env: Env, machine: Awaited<ReturnType<Env["connectPool"]>>) {
	env.builds.set("b1", { state: "queued", connectionId: POOL_CHOICE });
	await env.runtime.pool.asked({
		id: "b1",
		user: "U_member",
		repositoryId: env.channel.repositoryId,
		createdAt: new Date(env.now()).toISOString(),
	} as never, env.channel.id);
	await machine.pollWork();
	env.builds.get("b1")!.state = "running";
	await env.req("GET", "/api/pool/demand", { login: "member" });
}

/** Opens a session on the newest link and starts a turn on it: the turn as the machine received it, and how it ended. */
async function turnOn(env: Env, link: any, session = "s1") {
	let started = link.next("start").then((start: any) =>
		link.send({ type: "started", session: start.session })
	);
	let opened = await env.server.links.at(-1)!.startSession(session, {
		channelId: env.channel.id,
		isolated: false,
	});
	await started;
	let handle = Promise.resolve(
		opened.doPromptTurn({ prompt: "work", skills: [], tools: [], emit: () => {} }),
	);
	let done = handle.then((h: any) => h.done).then(
		() => "finished",
		(error: Error) => error.message,
	);
	let sent = await Promise.race([link.next("turn"), Bun.sleep(1_000).then(() => undefined)]);
	return {
		sent,
		done,
		end: () =>
			sent && link.send({ type: "turn-end", session, turn: sent.turn, status: "finished" }),
	};
}

/** Ticks and sweeps, as a live server does every 15 seconds, while `polls` poll. */
async function pass(env: Env, ms: number, polls: Array<() => Promise<unknown>> = []) {
	for (let left = ms; left > 0; left -= 15_000) {
		env.advance(Math.min(15_000, left));
		await env.runtime.sweep();
		await env.req("GET", "/api/pool/demand", { login: "member" });
		for (let poll of polls) await poll().catch(() => {});
	}
}

describe("the unused-document stop under further races", () => {
	it(
		"a document opened again while the stop reads its machine still gets a runner for its next turn",
		async () => {
			let env = await poolServer({ snapshotImages: true });
			try {
				let { doc, machine } = await attached(env);
				let spare = await env.connectPool("pool-2", LINUX);
				env.advance(IDLE_MS + 1_000);
				let read = holdCall(
					env.storage.machines,
					"get",
					"stopPlanners",
					args => args[0] === machine.id,
				);
				let sweep = env.runtime.sweep();
				await read.held;
				// The lock section has run: the quiet runner heard it unused, and was released.
				expect(env.runtime.runnerState(machine.id).vm).not.toBe("open");
				await env.runtime.plannerAsked(doc, "chat-send", "U_member");
				read.release();
				await sweep;
				// The person sends a message.
				await env.runtime.plannerAsked(doc, "chat-send", "U_member");
				let offeredTo: string | undefined;
				for (let i = 0; i < 40 && !offeredTo; i++) {
					for (let vm of [machine, spare]) {
						let answer = await vm.poll([]).catch(() => ({}));
						if ((answer as any).planners?.some((p: { id: string }) => p.id === doc)) {
							offeredTo = vm.id;
						}
					}
					if (!offeredTo) await pass(env, 15_000);
				}
				expect(offeredTo).toBeDefined();
			} finally {
				await env.cleanup();
			}
		},
		60_000,
	);

	it(
		"two sweeps at once, one waiting in the stop, cut no turn and stop the Planner at most once",
		async () => {
			let env = await poolServer({ snapshotImages: true });
			try {
				let { machine, link } = await attached(env);
				await withBuild(env, machine);
				env.advance(IDLE_MS + 1_000);
				let read = holdCall(
					env.storage.machines,
					"get",
					"stopPlanners",
					args => args[0] === machine.id,
				);
				let first = env.runtime.sweep();
				await read.held;
				let second = env.runtime.sweep();
				let secondDone = await Promise.race([
					second.then(() => true),
					Bun.sleep(1_000).then(() => false),
				]);
				// The second sweep doesn't wait on the first.
				expect(secondDone).toBe(true);
				let turn = await turnOn(env, link);
				read.release();
				await first;
				await second;
				turn.end();
				let outcome = await Promise.race([
					turn.done,
					Bun.sleep(1_000).then(() => "no end"),
				]);
				let notices = env.notices.filter(([, text]) => text.includes("Nobody has used"));
				expect(turn.sent).toBeTruthy();
				expect(outcome).toBe("finished");
				expect(notices.length).toBeLessThanOrEqual(1);
			} finally {
				await env.cleanup();
			}
		},
		60_000,
	);

	it(
		"two sweeps at once, one waiting on the document's idle time, stop the Planner once",
		async () => {
			let env = await poolServer({ snapshotImages: true });
			try {
				let { doc, machine } = await attached(env);
				env.advance(IDLE_MS + 1_000);
				let read = holdCall(env.storage.channels, "get", "plannerIdleMs", args => args[0] === doc);
				let first = env.runtime.sweep();
				await read.held;
				await env.runtime.sweep();
				read.release();
				await first;
				await pass(env, 30_000, [() => machine.poll([doc])]);
				let notices = env.notices.filter(([, text]) => text.includes("Nobody has used"));
				expect(notices.length).toBeLessThanOrEqual(1);
			} finally {
				await env.cleanup();
			}
		},
		60_000,
	);

	it(
		"holds a turn whose fixOs read finishes after idleStopping began, instead of starting it during withdrawal",
		async () => {
			let env = await poolServer({ snapshotImages: true });
			try {
				let { doc, machine } = await attached(env);
				await withBuild(env, machine);
				env.advance(IDLE_MS + 1_000);
				// Hold runnerTurnStart during fixOs (channels.setNeeds / channels.get) while the sweep
				// reaches stopPlanners and enters idleStopping.
				let withdraw = holdCall(
					env.storage.plannerCredentials,
					"deleteForMachine",
					"withdrawPlanner",
				);
				let fixGate = holdCall(env.storage.channels, "get", "fixOs", args => args[0] === doc);
				let turnStart = env.runtime.runnerTurnStart(doc, {
					kind: "planner",
					session: "s1",
					turn: "t-fixos" as PlannerTurnId,
				});
				await fixGate.held;
				let sweep = env.runtime.sweep();
				await withdraw.held;
				// Now idleStopping holds doc while fixOs finishes.
				fixGate.release();
				expect(await turnStart).toBe("held");
				withdraw.release();
				await sweep;
			} finally {
				await env.cleanup();
			}
		},
		60_000,
	);

	it(
		"keeps a document used again while waiting on the pool lock, skips another document on the same machine, and handles a deleted machine record",
		async () => {
			let env = await poolServer({ snapshotImages: true });
			try {
				let { doc, machine } = await attached(env);
				await withBuild(env, machine);
				env.advance(IDLE_MS + 1_000);
				// A document used again while the sweep waits on storage (before the pool lock) is kept,
				// and its runner never receives `unused`.
				let read = holdCall(env.storage.channels, "get", "plannerIdleMs", args => args[0] === doc);
				let keptSweep = env.runtime.sweep();
				await read.held;
				await env.runtime.plannerAsked(doc, "chat-send", "U_member");
				read.release();
				await keptSweep;
				expect(env.runtime.runnerState(machine.id)).toMatchObject({ vm: "open" });
				expect(env.runtime.runnerState(machine.id).unused).toBeUndefined();
				// When the machine record is missing during stopPlanners, fallback label "The machine" is used.
				env.advance(IDLE_MS + 1_000);
				let origGet = env.storage.machines.get.bind(env.storage.machines);
				env.storage.machines.get = (async (id: string) => {
					if (id === machine.id && (new Error().stack ?? "").includes("stopPlanners")) {
						return undefined;
					}
					return origGet(id);
				}) as never;
				await env.runtime.sweep();
				let poll = await machine.poll([doc]);
				expect(poll.stopped?.[doc]).toBe(
					"Nobody has used this document for 5 minutes, so The machine stopped running its Planner.",
				);
			} finally {
				await env.cleanup();
			}
		},
		60_000,
	);
});
