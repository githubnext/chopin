import { describe, expect, it } from "bun:test";
import { AGENT_FEATURES } from "@chopin/agent-link";
import { POOL_CHOICE } from "@chopin/protocol/connector";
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
	await env.runtime.plannerUsed(doc, false, "U_member");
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
			let env = await poolServer();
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
				// The lock section has run: the quiet runner heard it unused.
				let during = env.runtime.runnerState(machine.id);
				await env.runtime.plannerUsed(doc, false, "U_member");
				read.release();
				await sweep;
				// The person sends a message.
				await env.runtime.plannerUsed(doc, true, "U_member", true);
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
				console.log(
					"runner while the stop read its machine:",
					during.vm,
					during.closeWhy,
					"then",
					env.runtime.runnerState(machine.id).vm,
					"offered to",
					offeredTo === spare.id
						? "the spare"
						: offeredTo === machine.id
						? "the first machine"
						: "nobody",
				);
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
			let env = await poolServer();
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
				console.log(
					"second sweep finished while the first waited:",
					secondDone,
					"turn sent:",
					!!turn.sent,
					"outcome:",
					outcome,
					"notices:",
					notices.length,
				);
				if (turn.sent) expect(outcome).toBe("finished");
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
			let env = await poolServer();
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
				console.log(
					"runner:",
					env.runtime.runnerState(machine.id).vm,
					env.runtime.runnerState(machine.id).closeWhy,
					"notices:",
					notices.length,
				);
				expect(notices.length).toBeLessThanOrEqual(1);
			} finally {
				await env.cleanup();
			}
		},
		60_000,
	);

	for (let finish of [false, true]) {
		it(
			`a deploy's hand-over while the stop withdraws the Planner (${
				finish
					? "the old process finishes its stop after the new one starts"
					: "the old process never finishes"
			}): the next turn runs`,
			async () => {
				let env = await poolServer();
				try {
					let { doc, machine, link } = await attached(env);
					await withBuild(env, machine);
					env.advance(IDLE_MS + 1_000);
					let withdraw = holdCall(
						env.storage.plannerCredentials,
						"deleteForMachine",
						"plannersIdle",
					);
					let old = env.runtime.sweep();
					await withdraw.held;
					await env.restart("handover");
					link.socket.close();
					await machine.reconnect();
					await env.runtime.plannerUsed(doc, true, "U_member", true);
					await machine.poll([doc]).catch(() => {});
					let next: any;
					try {
						next = await machine.backend(AGENT_FEATURES.portableIdle);
						await next.next("attached");
					} catch (error) {
						console.log("re-attach refused:", (error as Error).message.slice(0, 160));
					}
					if (finish) {
						withdraw.release();
						await old.catch(() => {});
					}
					let outcome = "no link";
					if (next) {
						await Bun.sleep(50);
						console.log(
							"new link after the old stop:",
							next.socket.readyState,
							JSON.stringify(next.messages).slice(0, 400),
							"credentials left:",
							JSON.stringify(
								await (env.storage.plannerCredentials as any).listForMachine?.(machine.id),
							),
						);
						await machine.poll([doc]).catch(() => {});
						let turn = await turnOn(env, next, "s2");
						if (turn.sent) {
							turn.end();
							outcome = await Promise.race([turn.done, Bun.sleep(1_000).then(() => "no end")]);
						} else {outcome = `not sent: ${await Promise.race([
								turn.done,
								Bun.sleep(200).then(() => "pending"),
							])}`;}
					}
					console.log(
						`hand-over mid-stop (finish=${finish}): runner ${
							env.runtime.runnerState(machine.id).vm
						}/${env.runtime.runnerState(machine.id).planner}, turn: ${outcome}`,
					);
					expect(outcome).toBe("finished");
					if (!finish) withdraw.release();
				} finally {
					await env.cleanup();
				}
			},
			60_000,
		);
	}
});
