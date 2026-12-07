import { describe, expect, it } from "bun:test";
import { AGENT_FEATURES } from "@chopin/agent-link";
import { POOL_CHOICE } from "@chopin/protocol/connector";
import { poolServer } from "../testing/pool-runners";
import type { Lease } from "../storage/model";

type Env = Awaited<ReturnType<typeof poolServer>>;
const LINUX = "os:linux,arch:x64,size:8";
/** A Linux runner's idle time. */
const IDLE_MS = 5 * 60_000;

/**
 * Holds the first read of machine `machineId` made from the place named `where` (a function on the
 * call stack) until `release` is called, as a slow storage read would.
 */
function holdMachineRead(env: Env, machineId: string, where: string) {
	let read = env.storage.machines.get.bind(env.storage.machines);
	let release!: () => void;
	let gate = new Promise<void>(resolve => {
		release = resolve;
	});
	let reached!: () => void;
	let held = new Promise<void>(resolve => {
		reached = resolve;
	});
	let armed = true;
	env.storage.machines.get = (async (id: string) => {
		if (armed && id === machineId && (new Error().stack ?? "").includes(where)) {
			armed = false;
			reached();
			await gate;
		}
		return read(id);
	}) as never;
	return { held, release };
}

/** Holds the first withdrawal of a document's Planner credentials on a machine until `release`. */
function holdWithdrawal(env: Env) {
	let credentials = env.storage.plannerCredentials;
	let withdraw = credentials.deleteForMachine.bind(credentials);
	let release!: () => void;
	let gate = new Promise<void>(resolve => {
		release = resolve;
	});
	let reached!: () => void;
	let held = new Promise<void>(resolve => {
		reached = resolve;
	});
	let armed = true;
	credentials.deleteForMachine = (async (lease: Lease, machineId: string, channelId?: string) => {
		if (armed) {
			armed = false;
			reached();
			await gate;
		}
		return withdraw(lease, machineId, channelId);
	}) as never;
	return { held, release };
}

/** A Planner attached and idle on a Linux runner that also runs a build of the same document. */
async function plannerAndBuild(env: Env) {
	let doc = env.channel.id;
	let machine = await env.connectPool("pool-1", LINUX);
	await env.runtime.plannerAsked(doc, "chat-send", "U_member");
	expect((await machine.poll([])).planners).toHaveLength(1);
	let link = await machine.backend(AGENT_FEATURES.portableIdle);
	await link.next("attached");
	await machine.poll([doc]);
	env.builds.set("b1", { state: "queued", connectionId: POOL_CHOICE });
	await env.runtime.pool.asked({
		id: "b1",
		user: "U_member",
		repositoryId: env.channel.repositoryId,
		createdAt: new Date(env.now()).toISOString(),
	} as never, doc);
	await machine.pollWork();
	env.builds.get("b1")!.state = "running";
	await env.req("GET", "/api/pool/demand", { login: "member" });
	return { doc, machine, link };
}

describe("an unused document's Planner stop, racing a turn", () => {
	it(
		"doesn't cut a turn that starts after the sweep judged the document unused, and keeps its Planner",
		async () => {
			let env = await poolServer({ snapshotImages: true });
			try {
				let { machine, link } = await plannerAndBuild(env);
				expect(env.runtime.runnerState(machine.id)).toMatchObject({ vm: "open", runs: 1 });
				let started = link.next("start").then(start =>
					link.send({ type: "started", session: start.session })
				);
				let session = await env.server.links.at(-1)!.startSession("s1", {
					channelId: env.channel.id,
					isolated: false,
				});
				await started;
				// Nobody has had the document open for longer than a Linux runner's 5 minutes; the build
				// still runs, so its runner stays.
				env.advance(IDLE_MS + 1_000);
				let read = holdMachineRead(env, machine.id, "stopPlanners");
				let sweep = env.runtime.sweep();
				await read.held;
				// The person comes back and sends a message, which reaches the machine while the sweep
				// reads the machine's label for its notice.
				await env.runtime.plannerAsked(env.channel.id, "chat-send", "U_member");
				let handle = await session.doPromptTurn({
					prompt: "work",
					skills: [],
					tools: [],
					emit: () => {},
				});
				let done = Promise.resolve(handle.done).then(
					() => "finished",
					(error: Error) => error.message,
				);
				let { turn: id } = await link.next("turn");
				expect(env.runtime.runnerState(machine.id).planner).toBe("running-turn");
				read.release();
				await sweep;
				link.send({ type: "turn-end", session: "s1", turn: id, status: "finished" });
				expect(await done).toBe("finished");
				expect(env.notices.map(([, text]) => text).join("\n")).not.toContain("Nobody has used");
			} finally {
				await env.cleanup();
			}
		},
		60_000,
	);

	it(
		"holds a turn asked once the stop is under way, and places the Planner again for it",
		async () => {
			let env = await poolServer({ snapshotImages: true });
			try {
				let { machine, link } = await plannerAndBuild(env);
				let started = link.next("start").then(start =>
					link.send({ type: "started", session: start.session })
				);
				let session = await env.server.links.at(-1)!.startSession("s1", {
					channelId: env.channel.id,
					isolated: false,
				});
				await started;
				env.advance(IDLE_MS + 1_000);
				let withdrawal = holdWithdrawal(env);
				let sweep = env.runtime.sweep();
				await withdrawal.held;
				// The stop is decided and its credentials are being withdrawn when the person sends a message.
				await env.runtime.plannerAsked(env.channel.id, "chat-send", "U_member");
				let outcome = await Promise.resolve(
					session.doPromptTurn({ prompt: "work", skills: [], tools: [], emit: () => {} }),
				).then(handle => Promise.resolve(handle.done)).then(
					() => "finished",
					(error: Error) => error.message,
				);
				expect(outcome).toBe("held");
				expect(env.runtime.runnerState(machine.id).planner).not.toBe("running-turn");
				withdrawal.release();
				await sweep;
				// Whoever asked meanwhile gets the Planner again on the runner, which its build keeps open.
				expect((await machine.poll([])).planners).toHaveLength(1);
			} finally {
				await env.cleanup();
			}
		},
		60_000,
	);

	it(
		"offers the Planner to no machine while its idle stop withdraws its copy, though the line had admitted it there",
		async () => {
			let env = await poolServer({ snapshotImages: true });
			try {
				let { machine } = await plannerAndBuild(env);
				env.advance(IDLE_MS + 1_000);
				let withdrawal = holdWithdrawal(env);
				let sweep = env.runtime.sweep();
				await withdrawal.held;
				// Someone asks for the Planner while its old copy's credentials are being withdrawn.
				await env.runtime.plannerAsked(env.channel.id, "chat-send", "U_member");
				let polled = await machine.poll([]);
				expect(polled.planners ?? []).toEqual([]);
				// The connector is told why its copy stopped instead.
				expect(polled.stopped).toEqual({
					[env.channel.id]: expect.stringContaining("stopped running its Planner"),
				});
				withdrawal.release();
				await sweep;
			} finally {
				await env.cleanup();
			}
		},
		60_000,
	);

	it(
		"doesn't offer the Planner whose stop completed while the poll read the channels it may offer",
		async () => {
			let env = await poolServer({ snapshotImages: true });
			try {
				let { machine } = await plannerAndBuild(env);
				// The poll reads the channels it may offer together, and that read is slow.
				let channels = env.storage.channels;
				let getMany = channels.getMany.bind(channels);
				let reached!: () => void;
				let held = new Promise<void>(resolve => {
					reached = resolve;
				});
				let release!: () => void;
				let gate = new Promise<void>(resolve => {
					release = resolve;
				});
				let armed = true;
				channels.getMany = (async (ids: readonly string[]) => {
					if (
						armed && ids.includes(env.channel.id)
						&& (new Error().stack ?? "").includes("plannerDocuments")
					) {
						armed = false;
						reached();
						await gate;
					}
					return getMany(ids);
				}) as never;
				let polled = machine.poll([], 5_000);
				await held;
				// Meanwhile the document goes unused, and its stop withdraws the Planner's copy and ends.
				env.advance(IDLE_MS + 1_000);
				await env.runtime.sweep();
				release();
				let answer = await polled;
				expect(answer.planners ?? []).toEqual([]);
				expect(answer.stopped?.[env.channel.id]).toEqual(expect.any(String));
			} finally {
				await env.cleanup();
			}
		},
		60_000,
	);

	it(
		"doesn't offer the Planner of a document archived while the poll made its answer",
		async () => {
			let env = await poolServer({ snapshotImages: true });
			try {
				let machine = await env.connectPool("pool-1", LINUX);
				await env.runtime.plannerAsked(env.channel.id, "chat-send", "U_member");
				// The poll lists the Planner, then reads the machine once more (`connector`) before it answers.
				let channels = env.storage.channels;
				let getMany = channels.getMany.bind(channels);
				let listed = false;
				channels.getMany = (async (ids: readonly string[]) => {
					if (ids.includes(env.channel.id)) listed = true;
					return getMany(ids);
				}) as never;
				let machines = env.storage.machines;
				let getMachine = machines.get.bind(machines);
				let reached!: () => void;
				let held = new Promise<void>(resolve => {
					reached = resolve;
				});
				let release!: () => void;
				let gate = new Promise<void>(resolve => {
					release = resolve;
				});
				let armed = true;
				machines.get = (async (id: string) => {
					if (
						armed && listed && id === machine.id && /\bconnector\b/.test(new Error().stack ?? "")
					) {
						armed = false;
						reached();
						await gate;
					}
					return getMachine(id);
				}) as never;
				let polled = machine.poll([], 5_000);
				await held;
				// Meanwhile the document is archived, as main.ts archives one.
				await env.storage.channels.archive({
					id: env.channel.id,
					now: new Date(),
					lease: env.lease,
				});
				env.runtime.documentArchived(env.channel.id);
				await env.server.attachments.documentEnded(env.channel.id);
				release();
				expect((await polled).planners ?? []).toEqual([]);
				// The next poll reads it archived, and offers it no more.
				expect((await machine.poll([], 200)).planners ?? []).toEqual([]);
			} finally {
				await env.cleanup();
			}
		},
		60_000,
	);

	it(
		"cancels the waiting Planner of a document archived before any machine took it, and tells no machine",
		async () => {
			let env = await poolServer({ snapshotImages: true });
			try {
				// Asked for while no machine is connected: it only waits in the line.
				await env.runtime.plannerAsked(env.channel.id, "chat-send", "U_member");
				await env.storage.channels.archive({
					id: env.channel.id,
					now: new Date(),
					lease: env.lease,
				});
				env.runtime.documentArchived(env.channel.id);
				await env.server.attachments.documentEnded(env.channel.id);
				let machine = await env.connectPool("pool-1", LINUX);
				// Nothing is offered, and no machine is told of a stop it never had.
				expect(await machine.poll([], 200)).toEqual({ waiting: true });
			} finally {
				await env.cleanup();
			}
		},
		60_000,
	);

	it(
		"offers the Planner again once its archived document is restored and asked for",
		async () => {
			let env = await poolServer({ snapshotImages: true });
			try {
				let machine = await env.connectPool("pool-1", LINUX);
				await env.runtime.plannerAsked(env.channel.id, "chat-send", "U_member");
				expect((await machine.poll([])).planners).toEqual([
					expect.objectContaining({ id: env.channel.id }),
				]);
				await env.storage.channels.archive({
					id: env.channel.id,
					now: new Date(),
					lease: env.lease,
				});
				env.runtime.documentArchived(env.channel.id);
				await env.server.attachments.documentEnded(env.channel.id);
				expect((await machine.poll([env.channel.id], 200)).planners ?? []).toEqual([]);
				await env.storage.channels.restore({
					id: env.channel.id,
					now: new Date(),
					lease: env.lease,
				});
				await env.runtime.plannerAsked(env.channel.id, "chat-send", "U_member");
				let offered: unknown[] | undefined;
				for (let attempt = 0; attempt < 5 && !offered?.length; attempt++) {
					offered = (await machine.poll([], 200)).planners;
				}
				expect(offered).toEqual([expect.objectContaining({ id: env.channel.id })]);
			} finally {
				await env.cleanup();
			}
		},
		60_000,
	);

	for (let timing of ["during-withdrawal", "after-withdrawal"] as const) {
		it(
			`doesn't offer the Planner in a poll whose answer was being read (${timing}), and says why it stopped`,
			async () => {
				let env = await poolServer({ snapshotImages: true });
				try {
					let { machine } = await plannerAndBuild(env);
					// The poll lists the Planner, then reads the machine once more (`connector`) before it answers.
					let channels = env.storage.channels;
					let getChannel = channels.get.bind(channels);
					let listed = false;
					channels.get = (async (id: string) => {
						if (id === env.channel.id) listed = true;
						return getChannel(id);
					}) as never;
					let machines = env.storage.machines;
					let getMachine = machines.get.bind(machines);
					let reached!: () => void;
					let held = new Promise<void>(resolve => {
						reached = resolve;
					});
					let release!: () => void;
					let gate = new Promise<void>(resolve => {
						release = resolve;
					});
					let armed = true;
					machines.get = (async (id: string) => {
						if (
							armed && listed && id === machine.id && /\bconnector\b/.test(new Error().stack ?? "")
						) {
							armed = false;
							channels.get = getChannel;
							reached();
							await gate;
						}
						return getMachine(id);
					}) as never;
					let polled = machine.poll([], 5_000);
					await held;
					// Meanwhile the document goes unused, and its stop withdraws the Planner's copy.
					env.advance(IDLE_MS + 1_000);
					let withdrawal = holdWithdrawal(env);
					let sweep = env.runtime.sweep();
					await withdrawal.held;
					if (timing === "after-withdrawal") {
						withdrawal.release();
						await sweep;
					}
					release();
					let answer = await polled;
					expect(answer.planners ?? []).toEqual([]);
					expect(answer.stopped?.[env.channel.id]).toEqual(expect.any(String));
					if (timing === "during-withdrawal") {
						withdrawal.release();
						await sweep;
					}
				} finally {
					await env.cleanup();
				}
			},
			60_000,
		);
	}

	it(
		"keeps a document whose attached Planner starts a turn while the sweep judges it, and judges it again only after another idle time",
		async () => {
			let env = await poolServer({ snapshotImages: true });
			try {
				let { machine, link } = await plannerAndBuild(env);
				let started = link.next("start").then(start =>
					link.send({ type: "started", session: start.session })
				);
				let session = await env.server.links.at(-1)!.startSession("s1", {
					channelId: env.channel.id,
					isolated: false,
				});
				await started;
				env.advance(IDLE_MS + 1_000);
				let read = holdMachineRead(env, machine.id, "stopPlanners");
				let sweep = env.runtime.sweep();
				await read.held;
				// A turn asked of the attached Planner, as an agent's or a reply's, starts without anyone
				// opening the document.
				let handle = await session.doPromptTurn({
					prompt: "work",
					skills: [],
					tools: [],
					emit: () => {},
				});
				let done = Promise.resolve(handle.done).then(
					() => "finished",
					(error: Error) => error.message,
				);
				let { turn: id } = await link.next("turn");
				// The machine's label takes a minute to read, so the Planner is kept a minute after the
				// sweep began.
				env.advance(60_000);
				read.release();
				await sweep;
				link.send({ type: "turn-end", session: "s1", turn: id, status: "finished" });
				expect(await done).toBe("finished");
				link.send({
					type: "flushed",
					session: "s1",
					turn: id,
					flushed: true,
					snapshot: null,
					omitted: [],
				});
				await Bun.sleep(20);
				// From here, each stop of the Planner withdraws its credentials on the machine.
				let withdrawn = 0;
				let credentials = env.storage.plannerCredentials;
				let withdraw = credentials.deleteForMachine.bind(credentials);
				credentials.deleteForMachine =
					(async (lease: Lease, machineId: string, channelId?: string) => {
						if (machineId === machine.id && channelId === env.channel.id) withdrawn++;
						return withdraw(lease, machineId, channelId);
					}) as never;
				// Not stopped before another idle time has passed since the sweep kept it, not since it began.
				env.advance(IDLE_MS - 2_000);
				await env.runtime.sweep();
				expect(withdrawn).toBe(0);
				env.advance(3_000);
				await env.runtime.sweep();
				expect(withdrawn).toBeGreaterThan(0);
			} finally {
				await env.cleanup();
			}
		},
		60_000,
	);

	it(
		"keeps a Planner whose turn ran and ended unsaved while the sweep judged its document",
		async () => {
			let env = await poolServer({ snapshotImages: true });
			try {
				let { machine, link } = await plannerAndBuild(env);
				let started = link.next("start").then(start =>
					link.send({ type: "started", session: start.session })
				);
				let session = await env.server.links.at(-1)!.startSession("s1", {
					channelId: env.channel.id,
					isolated: false,
				});
				await started;
				env.advance(IDLE_MS + 1_000);
				let read = holdMachineRead(env, machine.id, "stopPlanners");
				let sweep = env.runtime.sweep();
				await read.held;
				let handle = await session.doPromptTurn({
					prompt: "work",
					skills: [],
					tools: [],
					emit: () => {},
				});
				let { turn: id } = await link.next("turn");
				link.send({ type: "turn-end", session: "s1", turn: id, status: "finished" });
				await handle.done;
				// The turn is over and its files aren't saved yet when the stop would be decided.
				let withdrawn = 0;
				let credentials = env.storage.plannerCredentials;
				let withdraw = credentials.deleteForMachine.bind(credentials);
				credentials.deleteForMachine =
					(async (lease: Lease, machineId: string, channelId?: string) => {
						if (machineId === machine.id && channelId === env.channel.id) withdrawn++;
						return withdraw(lease, machineId, channelId);
					}) as never;
				read.release();
				await sweep;
				expect(withdrawn).toBe(0);
			} finally {
				await env.cleanup();
			}
		},
		60_000,
	);
});
