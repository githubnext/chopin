import { afterEach, describe, expect, it } from "bun:test";
import { AGENT_FEATURES, AGENT_VERSION } from "@chopin/agent-link";

import { Machines } from "../../auth/machines";
import { REST_QUIET_MS } from "../../auth/session";
import { linkAuth, linkServer, rawLink } from "../../testing/agent-link";
import { storedMachineMay } from "../../testing/machine-may";
import { runnerKey } from "../../experiments/runner-key";
import { MachinePlanners } from "./machine-planners";
import { plannerWorkRunning, restTurn } from "./turn-rests";

let cleanups: Array<() => unknown> = [];
afterEach(async () => {
	for (let cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

async function until(check: () => boolean, ms = 4_000) {
	for (let deadline = Date.now() + ms; !check() && Date.now() < deadline;) await Bun.sleep(10);
	expect(check()).toBe(true);
}

/**
 * A server with a pool machine's Planner, wired as `main.ts` wires it: each turn rests on the login
 * it runs on before it starts, and a login's end releases what it holds, a sign-out everywhere also
 * ending the Planners its person's sign-ins hold on machines.
 */
async function heldServer() {
	let linked = await linkAuth(undefined, { persistent: true });
	let { auth, storage, sessions } = linked;
	let lease = (await storage.leases.acquire("writer", "test", 60_000))!;
	let machines = new Machines(storage, () => new Date(), {
		key: new Uint8Array(32).fill(7),
		lease: () => lease,
	});
	let planners = new MachinePlanners({
		machines,
		sessions,
		storage,
		lease: () => lease,
		machineMay: storedMachineMay(storage.machines),
		github: auth.github,
		config: auth.config,
	});
	let server: ReturnType<typeof linkServer> = linkServer(
		auth,
		2_000,
		20,
		2_000,
		undefined,
		planners,
		{
			turnHeld: (channelId, start) =>
				restTurn(server.attachments, sessions, auth.config.origin, channelId, start),
		},
	);
	cleanups.push(server.stop);
	linked.revocations.add(id => server.attachments.sessionRevoked(id));
	linked.revocations.add(async (id, ended) => {
		if (ended?.because) await planners.signInEnded(id);
	});
	/** One look, as the server's timer takes them, at whether what rests on each login still runs. */
	let sweep = () =>
		sessions.sweep(rest => plannerWorkRunning(server.attachments, () => false, rest));
	/** The member's pool machine, leased for the document, its Planner attached and a session open. */
	async function attachedPlanner(features?: string) {
		let { machine } = await machines.pairPool("member-vm");
		let runner = { key: runnerKey(linked.channel.id, "U_member"), document: linked.channel.id };
		expect(
			await storage.machines.lease(
				lease,
				machine.id,
				{ ...runner, userId: "U_member" },
				new Date(),
			),
		).toBe(true);
		let issued = await planners.issue(
			(await storage.machines.get(machine.id))!,
			linked.channel.id,
			"U_member",
		);
		let raw = await rawLink(server.url, issued.token, features);
		cleanups.push(() => raw.socket.close());
		raw.send({ type: "attach", version: AGENT_VERSION, document: linked.channel.id });
		await raw.next("attached");
		let started = raw.next("start").then(start => {
			raw.send({ type: "started", session: start.session });
		});
		let session = await server.links.at(-1)!.startSession("planner-turns", {
			channelId: linked.channel.id,
			isolated: false,
		});
		await started;
		return { raw, session };
	}
	/** A turn of the Planner, begun: the client has it. */
	async function begin(attached: Awaited<ReturnType<typeof attachedPlanner>>, prompt = "go on") {
		let control = await attached.session.doPromptTurn({
			prompt,
			skills: [],
			tools: [],
			emit: () => {},
		});
		// How the turn ended, as Chat hears it.
		let done = Promise.resolve(control.done).then(
			() => "finished",
			(error: unknown) => String(error),
		);
		let { turn: id } = await attached.raw.next("turn");
		return {
			id,
			done,
			end: async () => {
				attached.raw.send({
					type: "turn-end",
					session: "planner-turns",
					turn: id,
					status: "finished",
				});
				expect(await done).toBe("finished");
			},
		};
	}
	let login = linked.logins.get("member")!;
	return { ...linked, server, planners, sweep, attachedPlanner, begin, login };
}

describe("a pool machine's Planner whose requester signs out of the browser", () => {
	it("outlives the sign-out, finishing the turn it is running, then ends once that turn has ended", async () => {
		let h = await heldServer();
		let attached = await h.attachedPlanner();
		let turn = await h.begin(attached);
		expect(await h.signOut("member")).toBe(h.login);
		expect(h.sessions.held(h.login)).toBe(true);
		// Many link rechecks later its Planner is still attached, its renewals going through the
		// sign-in signed out of.
		await Bun.sleep(200);
		expect(h.server.attachments.attached(h.channel.id)).toBe(true);
		await h.sweep();
		h.clock.skewMs += REST_QUIET_MS;
		await h.sweep();
		expect(h.sessions.held(h.login)).toBe(true);
		await turn.end();
		// The turn is over: after the quiet time the sign-in goes, and the Planner with it.
		await h.sweep();
		h.clock.skewMs += REST_QUIET_MS;
		await h.sweep();
		expect(h.sessions.held(h.login)).toBe(false);
		expect(await h.storage.sessions.get(h.login, new Date())).toBeUndefined();
		await until(() => !h.server.attachments.attached(h.channel.id));
	});

	it("keeps the sign-in until a turn whose files aren't saved yet is said to be saved", async () => {
		let h = await heldServer();
		let attached = await h.attachedPlanner(AGENT_FEATURES.portableIdle);
		let turn = await h.begin(attached);
		await h.signOut("member");
		await turn.end();
		attached.raw.send({
			type: "flushed",
			session: "planner-turns",
			turn: turn.id,
			flushed: false,
			omitted: [{ reason: "uncaptured" }],
		});
		await Bun.sleep(50);
		await h.sweep();
		h.clock.skewMs += REST_QUIET_MS;
		await h.sweep();
		expect(h.sessions.held(h.login)).toBe(true);
		attached.raw.send({
			type: "flushed",
			session: "planner-turns",
			turn: turn.id,
			flushed: true,
			snapshot: null,
		});
		await Bun.sleep(50);
		await h.sweep();
		h.clock.skewMs += REST_QUIET_MS;
		await h.sweep();
		expect(h.sessions.held(h.login)).toBe(false);
	});

	it("starts no new turn on the sign-in it signed out of, whoever asks: they sign in again to start new work", async () => {
		let h = await heldServer();
		let attached = await h.attachedPlanner();
		let turn = await h.begin(attached);
		await h.signOut("member");
		// A background job's turn on the same Planner, as a teammate's request would start.
		let started = attached.raw.next("start").then(start => {
			attached.raw.send({ type: "started", session: start.session });
		});
		let job = await h.server.links.at(-1)!.startSession("job", {
			channelId: h.channel.id,
			isolated: true,
		});
		await started;
		expect(job.doPromptTurn({ prompt: "summarize", skills: [], tools: [], emit: () => {} }))
			.rejects.toThrow(
				"@member signed out of Chopin, so their Planner starts no new turn. "
					+ "They can sign in again at https://chopin.test to start new work.",
			);
		await Bun.sleep(50);
		expect(attached.raw.messages.some(message => message.type === "turn")).toBe(false);
		// The turn that was running still finishes.
		expect(h.server.attachments.attached(h.channel.id)).toBe(true);
		await turn.end();
	});

	it("ends at once when its requester signs out everywhere", async () => {
		let h = await heldServer();
		let attached = await h.attachedPlanner();
		let turn = await h.begin(attached);
		expect(await h.sessions.signOutEverywhere("U_member")).toBeGreaterThan(0);
		await until(() => !h.server.attachments.attached(h.channel.id));
		expect(await turn.done).toContain("disconnected during the turn");
		expect(await h.storage.sessions.get(h.login, new Date())).toBeUndefined();
	});

	it("ends with no turn running, as before, once the sign-out finds nothing resting on the sign-in", async () => {
		let h = await heldServer();
		let attached = await h.attachedPlanner();
		await (await h.begin(attached)).end();
		// Quiet long enough that its turn no longer rests on the sign-in.
		await h.sweep();
		h.clock.skewMs += REST_QUIET_MS;
		await h.sweep();
		expect(await h.signOut("member")).toBe(h.login);
		expect(h.sessions.held(h.login)).toBe(false);
		await until(() => !h.server.attachments.attached(h.channel.id));
	});
});
