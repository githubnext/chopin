import { afterEach, describe, expect, it } from "bun:test";
import { AGENT_VERSION, LINK_CLOSE } from "@chopin/agent-link";
import { CONNECTOR_PROTOCOL_HEADER, CONNECTOR_VERSION_HEADER } from "@chopin/protocol/connector";
import { MICROVMS } from "../../testing/microvms";

import { ActiveOwnerBindings } from "../../agent/active-owner";
import { documentUrl } from "../../channels/document-url";
import { MachineError, Machines } from "../../auth/machines";
import { Sessions } from "../../auth/session";
import { CONNECTOR_PROTOCOLS, registerExperimentRoutes } from "../../experiments/routes";
import { Router } from "../../http/router";
import {
	attach,
	LINK_PERSISTENCE,
	linkAuth,
	linkServer,
	MEMBER_TOKEN,
	rawLink,
	scriptedPlanner,
	upgradeRequest,
} from "../../testing/agent-link";
import { hostInputRoom } from "../../testing/decisions";
import { createHumanInput } from "../atomic/human-input";
import { createRemoteAdapter } from "./adapter";
import { plannerToActOn } from "../../questions/answer-turns";
import * as Store from "../../questions/store";
import { MachinePlanners } from "./machine-planners";
import { PlannerAttachments } from "./attachments";
import { holdsMachineMay, storedMachineMay } from "../../testing/machine-may";
import { runnerKey } from "../../experiments/runner-key";

import type { RemotePlanner } from "./registry";

let cleanups: Array<() => unknown> = [];
afterEach(async () => {
	for (let cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

/**
 * A server running HARNESS=remote with pool machines: the connector routes and the agent
 * connection. With `local`, as under AUTH_MODE=local, there is no machine key, so no Planner
 * credentials are handed out.
 */
async function machineServer(
	options: { revalidateEveryMs?: number; local?: boolean; persistent?: boolean } = {},
) {
	let linked = await linkAuth(undefined, options.persistent ? { persistent: true } : {});
	let { auth, storage, sessions } = linked;
	let lease = (await storage.leases.acquire("writer", "test", 60_000))!;
	let machines = new Machines(storage, () => new Date(), {
		...(options.local ? {} : { key: new Uint8Array(32).fill(7) }),
		lease: () => lease,
	});
	let time = { offsetMs: 0 };
	let planners = new MachinePlanners({
		machines,
		sessions,
		storage,
		lease: () => lease,
		machineMay: storedMachineMay(storage.machines),
		github: auth.github,
		config: auth.config,
		clock: () => new Date(Date.now() + time.offsetMs),
	});
	let server = linkServer(auth, 2_000, options.revalidateEveryMs, 2_000, undefined, planners);
	cleanups.push(server.stop);
	linked.revocations.add(id => server.attachments.sessionRevoked(id));
	let router = new Router();
	registerExperimentRoutes(router, { ...auth, machines } as never, {
		lease: () => lease,
		changed: () => {},
		context: async () => ({ source: "# Context", revision: 0 }),
		planners,
	});
	/**
	 * A pool machine leased as `document`'s runner for `userId`, as the line leases one for their
	 * request (the line itself is planner-dispatch's to test).
	 */
	async function pair(login: string, userId: string, document = linked.channel.id) {
		let { machine, token } = await machines.pairPool(`${login}-laptop`);
		let runner = { key: runnerKey(document, userId), document, userId };
		expect(await storage.machines.lease(lease, machine.id, runner, new Date())).toBe(true);
		return { machine: (await storage.machines.get(machine.id))!, token };
	}
	/**
	 * The Planner credential a machine's connector is handed for one document, for whom its runner
	 * was leased, as `/api/connector/planner` hands it once the line placed the Planner there; refused
	 * as that route refuses it, with the machine's own refusal.
	 */
	async function credential(token: string, document: string) {
		try {
			let machine = await machines.authenticate(token);
			let issued = await planners.issue(machine, document, machine.lease!.userId);
			return { status: 200, body: issued as Record<string, any> };
		} catch (error) {
			if (!(error instanceof MachineError)) throw error;
			return { status: 401, body: { error: error.code } as Record<string, any> };
		}
	}
	/** `/api/connector/planner` itself, as a machine's connector asks it. */
	async function asked(token: string, document: string) {
		let response = await router.handle(
			new Request(`${auth.config.origin}/api/connector/planner`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `Bearer ${token}`,
					[CONNECTOR_VERSION_HEADER]: "dev",
					[CONNECTOR_PROTOCOL_HEADER]: String(CONNECTOR_PROTOCOLS.max),
					...MICROVMS,
				},
				body: JSON.stringify({ document }),
			}),
			new URL(`${auth.config.origin}/api/connector/planner`),
		);
		return { status: response!.status, body: await response!.json() as Record<string, any> };
	}
	async function owner(channelId: string) {
		return (await storage.channels.readAgent(channelId, new Date()))?.agent;
	}
	return { ...linked, machines, lease, planners, server, pair, credential, asked, owner, time };
}

describe("a pool machine's Planner", () => {
	it("gets a short-lived credential only for the document its machine is the runner of, while the machine lasts", async () => {
		let { pair, credential, channel, machines } = await machineServer();
		let member = await pair("member", "U_member");
		let issued = await credential(member.token, channel.id);
		expect(issued.status).toBe(200);
		expect(issued.body.token).toMatch(/^chopin_p_[A-Za-z0-9_-]{43}$/);
		let lifetime = issued.body.expiresAt - Date.now();
		expect(lifetime).toBeGreaterThan(14 * 60_000);
		expect(lifetime).toBeLessThanOrEqual(15 * 60_000);

		expect(await credential(member.token, crypto.randomUUID()))
			.toMatchObject({ status: 401, body: { error: "machine-revoked" } });
		expect(await credential("chopin_m_" + "x".repeat(43), channel.id))
			.toMatchObject({ status: 401, body: { error: "machine-revoked" } });
		await machines.revokePool(member.machine.id);
		expect(await credential(member.token, channel.id))
			.toMatchObject({ status: 401, body: { error: "machine-revoked" } });
	});

	it("gets its credential and attaches by its document's id or address with no new read of the repository from GitHub", async () => {
		let { pair, credential, channel, server, auth, storage } = await machineServer();
		let github = auth.github as { repository: (...args: never[]) => Promise<unknown> };
		let direct = github.repository.bind(github);
		let reads = 0;
		github.repository = (...args) => {
			reads++;
			return direct(...args);
		};
		let member = await pair("member", "U_member");
		let { body } = await credential(member.token, channel.id);
		let client = await attach(server.url, channel.id, scriptedPlanner().handlers, body.token);
		await client.detach();
		// Its address, as a backend's CHOPIN_DOCUMENT names it.
		let again = await credential(member.token, channel.id);
		let addressed = await attach(
			server.url,
			new URL(await documentUrl(channel, storage.channels), auth.config.origin).href,
			scriptedPlanner().handlers,
			again.body.token,
		);
		expect(addressed.document).toMatchObject({ id: channel.id });
		await addressed.detach();
		expect(reads).toBe(0);

		// Another document's address is located as before, and refused for this credential.
		let other = await storage.channels.create({
			id: crypto.randomUUID(),
			repositoryId: "R_score",
			repositoryOwner: "octo-org",
			repositoryName: "score",
			title: "Other document",
			createdBy: "U_member",
			now: new Date(),
		});
		let third = await credential(member.token, channel.id);
		let raw = await rawLink(server.url, third.body.token);
		raw.send({ type: "attach", version: AGENT_VERSION, document: other.id });
		expect(await raw.next("refused")).toMatchObject({ code: "repository-forbidden" });
		raw.socket.close();
	});

	it("is refused when the server does not run the remote Planner", async () => {
		let { auth, storage, channel } = await linkAuth();
		let machines = new Machines(storage, () => new Date(), {
			key: new Uint8Array(32).fill(7),
		});
		let router = new Router();
		let lease = (await storage.leases.acquire("writer", "test", 60_000))!;
		registerExperimentRoutes(router, { ...auth, machines } as never, {
			lease: () => lease,
			changed: () => {},
			context: async () => ({ source: "", revision: 0 }),
		});
		let { token } = await machines.pairPool("pool-linux-1");
		let response = await router.handle(
			new Request(`${auth.config.origin}/api/connector/planner`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `Bearer ${token}`,
					[CONNECTOR_PROTOCOL_HEADER]: String(CONNECTOR_PROTOCOLS.max),
				},
				body: JSON.stringify({ document: channel.id }),
			}),
			new URL(`${auth.config.origin}/api/connector/planner`),
		);
		expect(response!.status).toBe(404);
	});

	it("is refused under AUTH_MODE=local, where no Planner credential is handed out", async () => {
		let { pair, asked, channel } = await machineServer({ local: true });
		let member = await pair("member", "U_member");
		expect(await asked(member.token, channel.id))
			.toMatchObject({ status: 404, body: { error: "not-found" } });
	});

	it("is handed no credential by a person's own machine's connector, which runs no Planner", async () => {
		let { asked, channel, storage } = await machineServer();
		// One paired before people's own machines went, not yet revoked.
		let token = "chopin_m_" + "P".repeat(43);
		await storage.machines.create({
			id: crypto.randomUUID(),
			owner: { kind: "user", userId: "U_member" },
			label: "member-laptop",
			repositories: [],
			autoRun: false,
			tokenHash: new Uint8Array(new Bun.CryptoHasher("sha256").update(token).digest()),
			createdAt: new Date(),
			lastSeenAt: new Date(),
		});
		expect(await asked(token, channel.id)).toMatchObject({
			status: 409,
			body: { error: "run-unknown" },
		});
	});

	it("rests on its requester's own sign-in: one who never signed in gets no Planner", async () => {
		let { pair, credential, channel, server } = await machineServer();
		// The guest can push but has never signed in to Chopin in a browser: no machine lends them a
		// GitHub token of its own.
		let guest = await pair("guest", "U_guest");
		let { body } = await credential(guest.token, channel.id);
		await expect(rawLink(server.url, body.token)).rejects.toThrow("raw link failed");
		expect(server.attachments.attached(channel.id)).toBe(false);
	});

	it("is held through a login delegated from its requester's sign-in, and its repository tools use their token", async () => {
		let { pair, credential, channel, server, owner, auth, logins } = await machineServer();
		let member = await pair("member", "U_member");
		let { body } = await credential(member.token, channel.id);
		let client = await attach(server.url, channel.id, scriptedPlanner().handlers, body.token);
		cleanups.push(() => client.detach());
		expect(server.attachments.holder(channel.id)).toBe("member");
		let held = await owner(channel.id);
		expect(held?.ownerSessionId).toBeDefined();
		// A login of its own, delegated from hers, never her browser's own.
		expect([...logins.values()]).not.toContain(held!.ownerSessionId);
		let binding = await new ActiveOwnerBindings(auth as never).resolve(channel.id);
		expect(binding?.token).toMatch(/^member-browser-login/);
		binding?.release();
	});

	it("ends when its requester signs out of the browser", async () => {
		let { pair, credential, channel, server, signOut, logins } = await machineServer({
			revalidateEveryMs: 20,
		});
		let member = await pair("member", "U_member");
		let { body } = await credential(member.token, channel.id);
		let raw = await rawLink(server.url, body.token);
		raw.send({ type: "attach", version: AGENT_VERSION, document: channel.id });
		await raw.next("attached");
		expect(await signOut("member")).toBe(logins.get("member"));
		for (let tries = 0; server.attachments.attached(channel.id) && tries < 100; tries++) {
			await Bun.sleep(20);
		}
		expect(server.attachments.attached(channel.id)).toBe(false);
		raw.socket.close();
	});

	it("is closed, and its credentials refused, once the machine token they were handed under is replaced", async () => {
		for (let elsewhere of [false, true]) {
			let { pair, credential, channel, server, machines, planners, storage } = await machineServer(
				{ revalidateEveryMs: 20 },
			);
			let member = await pair("member", "U_member");
			let stolen = (await credential(member.token, channel.id)).body.token;
			let unused = (await credential(member.token, channel.id)).body.token;
			let raw = await rawLink(server.url, stolen);
			raw.send({ type: "attach", version: AGENT_VERSION, document: channel.id });
			await raw.next("attached");
			let replacement = "chopin_m_" + "R".repeat(43);
			let hash = new Uint8Array(new Bun.CryptoHasher("sha256").update(replacement).digest());
			await storage.machines.issueToken(
				member.machine.id,
				{ tokenHash: member.machine.tokenHash },
				{
					hash,
					issuedAt: new Date(),
				},
			);
			let replacing = elsewhere
				? new Machines(storage, () => new Date(), {
					key: new Uint8Array(32).fill(7),
				})
				: machines;
			await replacing.authenticate(replacement);
			expect(await upgrade(server.url, unused)).toBe(401);
			expect(await upgrade(server.url, stolen)).toBe(401);
			expect((await raw.next("refused")).code).toBe("access-revoked");
			expect(server.attachments.attached(channel.id)).toBe(false);
			if (!elsewhere) {
				let digest = new Uint8Array(new Bun.CryptoHasher("sha256").update(unused).digest());
				for (
					let wait = 0;
					wait < 100 && await storage.plannerCredentials.find(digest, new Date());
					wait++
				) {
					await Bun.sleep(5);
				}
				expect(await storage.plannerCredentials.find(digest, new Date())).toBeUndefined();
			}
			let renewed = (await credential(replacement, channel.id)).body.token;
			expect(await planners.redeem(renewed)).toMatchObject({ channelId: channel.id });
			raw.socket.close();
		}
	});

	it("is handed no credential, and opens no link, for a machine token replaced while it was asked", async () => {
		let { pair, credential, channel, machines, planners, storage } = await machineServer();
		let member = await pair("member", "U_member");
		let read = await machines.authenticate(member.token);
		let issued = (await credential(member.token, channel.id)).body.token;
		let replacement = "chopin_m_" + "R".repeat(43);
		let hash = new Uint8Array(new Bun.CryptoHasher("sha256").update(replacement).digest());
		await storage.machines.issueToken(member.machine.id, { tokenHash: member.machine.tokenHash }, {
			hash,
			issuedAt: new Date(),
		});
		let find = storage.plannerCredentials.find.bind(storage.plannerCredentials);
		let reached = Promise.withResolvers<void>();
		let held = Promise.withResolvers<void>();
		storage.plannerCredentials.find = async (...args) => {
			let found = await find(...args);
			reached.resolve();
			await held.promise;
			return found;
		};
		let redeeming = planners.redeem(issued).catch(error => error);
		await reached.promise;
		await machines.authenticate(replacement);
		held.resolve();
		expect(await redeeming).toBeInstanceOf(MachineError);
		storage.plannerCredentials.find = find;
		let late = await planners.issue(read, channel.id, "U_member").catch(error => error);
		expect(late).toBeInstanceOf(MachineError);
		expect(await storage.plannerCredentials.forDocument(member.machine.id, channel.id, new Date()))
			.toEqual([]);
	});

	it("is closed with access-revoked as soon as the machine is disconnected", async () => {
		let { pair, credential, channel, server, machines, owner } = await machineServer();
		let member = await pair("member", "U_member");
		let { body } = await credential(member.token, channel.id);
		let raw = await rawLink(server.url, body.token);
		raw.send({ type: "attach", version: AGENT_VERSION, document: channel.id });
		await raw.next("attached");
		await machines.revokePool(member.machine.id);
		expect(await raw.next("refused")).toEqual({
			type: "refused",
			code: "access-revoked",
			message: "The machine member-laptop that connected member to this document was "
				+ "disconnected from Chopin, so the connection was released.",
		});
		expect((await raw.closed).code).toBe(LINK_CLOSE.forbidden);
		expect(server.attachments.attached(channel.id)).toBe(false);
		expect((await owner(channel.id))?.ownerSessionId).toBeUndefined();
		// The credential it still holds no longer opens a link.
		let upgrade = await upgradeRequest(server.url, { authorization: `Bearer ${body.token}` });
		expect(upgrade.status).toBe(401);
	});

	it("attaches only the document its credential names, while a bearer client attaches another", async () => {
		let { pair, credential, channel, server, storage } = await machineServer();
		let other = await storage.channels.create({
			id: crypto.randomUUID(),
			repositoryId: "R_score",
			repositoryOwner: "octo-org",
			repositoryName: "score",
			title: "Other document",
			createdBy: "U_member",
			now: new Date(),
		});
		let member = await pair("member", "U_member");
		let { body } = await credential(member.token, channel.id);
		let raw = await rawLink(server.url, body.token);
		raw.send({ type: "attach", version: AGENT_VERSION, document: other.id });
		expect(await raw.next("refused")).toMatchObject({ code: "repository-forbidden" });
		expect((await raw.closed).code).toBe(LINK_CLOSE.forbidden);
		expect(server.attachments.attached(other.id)).toBe(false);

		let bearer = await attach(server.url, other.id, scriptedPlanner().handlers, MEMBER_TOKEN);
		cleanups.push(() => bearer.detach());
		expect(server.attachments.attached(other.id)).toBe(true);
	});

	it("opens links with a credential until it expires, then refuses it before upgrading", async () => {
		let { pair, credential, channel, server, time, planners } = await machineServer();
		let member = await pair("member", "U_member");
		let { body } = await credential(member.token, channel.id);
		let upgrade = (token: string) =>
			upgradeRequest(server.url, { authorization: `Bearer ${token}` });
		expect((await upgrade("chopin_p_" + "x".repeat(43))).status).toBe(401);
		// A backend whose socket dropped reattaches with the same credential.
		expect(await planners.redeem(body.token)).toMatchObject({ channelId: channel.id });
		expect(await planners.redeem(body.token)).toMatchObject({ channelId: channel.id });
		time.offsetMs = 15 * 60_000 + 1;
		expect((await upgrade(body.token)).status).toBe(401);
		expect(await planners.redeem(body.token)).toBeUndefined();
	});

	it("judges a credential's expiry on storage's clock, so a process whose clock runs behind still refuses an expired one", async () => {
		let { pair, credential, channel, server, time, planners, storage } = await machineServer();
		// Storage's own clock, the database's that every process shares: the credential is stamped by it.
		let database = { offsetMs: 0 };
		(storage as { now?: () => Promise<Date> }).now = async () =>
			new Date(Date.now() + database.offsetMs);
		let member = await pair("member", "U_member");
		// Handed out just over 15 minutes ago by the database's clock, which reads now again since.
		database.offsetMs = -(15 * 60_000 + 1);
		let { body } = await credential(member.token, channel.id);
		database.offsetMs = 0;
		let upgrade = (token: string) =>
			upgradeRequest(server.url, { authorization: `Bearer ${token}` });
		// This process's clock runs two hours behind, by which the credential has time left.
		time.offsetMs = -2 * 60 * 60_000;
		expect(await planners.redeem(body.token)).toBeUndefined();
		expect((await upgrade(body.token)).status).toBe(401);
		// One handed out now still opens its link.
		let fresh = await credential(member.token, channel.id);
		expect(await planners.redeem(fresh.body.token)).toMatchObject({ channelId: channel.id });
	});

	it("accepts a credential in a process that starts after it was issued, with no wait for a renewal", async () => {
		let { pair, credential, channel, machines, sessions, storage, auth, lease } =
			await machineServer();
		let member = await pair("member", "U_member");
		let { body } = await credential(member.token, channel.id);
		let restarted = new MachinePlanners({
			machines,
			sessions,
			storage,
			lease: () => lease,
			machineMay: storedMachineMay(storage.machines),
			github: auth.github,
			config: auth.config,
		});
		let next = linkServer(auth, 2_000, undefined, 2_000, undefined, restarted);
		cleanups.push(next.stop);
		// The new process holds nothing in memory: the credential is known only by its digest in storage.
		expect(await restarted.redeem(body.token)).toMatchObject({
			channelId: channel.id,
			machine: { id: member.machine.id },
		});
		let client = await attach(next.url, channel.id, scriptedPlanner().handlers, body.token);
		cleanups.push(() => client.detach());
		expect(next.attachments.attached(channel.id)).toBe(true);
		expect(next.attachments.holder(channel.id)).toBe("member");
	});

	it("is shown as attached through its window by the process that takes over a cut, and its backend takes it back with its credential once its requester's sign-in is back", async () => {
		let {
			pair,
			credential,
			channel,
			machines,
			storage,
			auth,
			cookies,
			lease,
			sessions: browserSessions,
		} = await machineServer({ persistent: true });
		let member = await pair("member", "U_member");
		let { body } = await credential(member.token, channel.id);
		let planners = (sessions: Sessions) =>
			new MachinePlanners({
				machines,
				sessions,
				storage,
				lease: () => lease,
				machineMay: storedMachineMay(storage.machines),
				github: auth.github,
				config: auth.config,
			});
		let leaseA = (await storage.leases.acquire("chopin:writer", "first", 60_000))!;
		let first = linkServer(auth, 2_000, undefined, 2_000, undefined, planners(browserSessions), {
			options: {
				store: {
					put: hold => storage.plannerHolds.put(leaseA, hold),
					delete: async id => void await storage.plannerHolds.delete(leaseA, id),
				},
			},
		});
		cleanups.push(first.stop);
		let raw = await rawLink(first.url, body.token, "resumable-sessions, restart-notice");
		raw.send({ type: "attach", version: AGENT_VERSION, document: channel.id });
		await raw.next("attached");
		let planner: RemotePlanner = { channelId: channel.id, isolated: false };
		let unanswered = () => new Promise<never>(() => {});
		planner.humanInput = () =>
			({
				questionnaire: unanswered,
				confirm: unanswered,
				select: unanswered,
				input: unanswered,
				editor: unanswered,
			}) as never;
		let sessionId = crypto.randomUUID();
		let opening = createRemoteAdapter(() => ({ link: first.links.at(-1)!, planner })).doStart({
			sessionId,
			sandboxSession: {
				defaultWorkingDirectory: "/tmp",
				async run() {
					return { exitCode: 0, stdout: "", stderr: "" };
				},
				async destroy() {},
			} as never,
			sessionWorkDir: "/tmp",
		});
		raw.send({ type: "started", session: (await raw.next("start")).session });
		cleanups.push(() => void opening.then(session => session.doDestroy()));
		await opening;
		// A question nobody answers is work the client keeps across the restart.
		raw.send({
			type: "input-request",
			request: "ask-1",
			session: sessionId,
			input: { method: "confirm", title: "Ship?", message: "Now." },
		});
		for (
			let deadline = Date.now() + 2_000;
			!first.attachments.waiting(channel.id) && Date.now() < deadline;
		) {
			await Bun.sleep(5);
		}
		expect(first.attachments.waiting(channel.id)).toBe(true);
		let oldLogin =
			(await storage.channels.readAgent(channel.id, new Date()))!.agent!.ownerSessionId;

		// The cut: state kept, lease released, the links closed with 1012.
		first.attachments.shutdown();
		await first.attachments.persist(first.attachments.freeze(10_000));
		for (let link of first.links) link.restart(10_000);
		await storage.leases.release(leaseA);
		let [row] = await storage.plannerHolds.list();
		expect(row).toMatchObject({ machine: "member-laptop", login: "member" });
		// A machine's delegated login lasts one process, so the row names the machine and no login.
		expect(row!.ownerSessionId).toBeUndefined();

		// The next process: nothing in memory, the machine's login ended by the startup reset, and its
		// requester's browser sign-in kept, as a deployment keeps it.
		let leaseB = (await storage.leases.acquire("chopin:writer", "second", 60_000))!;
		await storage.sessions.reset(new Date(), leaseB, 60_000);
		expect((await storage.channels.readAgent(channel.id, new Date()))?.agent?.ownerSessionId)
			.toBeUndefined();
		let sessions = new Sessions(storage, false, undefined, { persistence: LINK_PERSISTENCE });
		let restartedPlanners = planners(sessions);
		let attachments = new PlannerAttachments({ ...auth, sessions } as never, 2_000, {
			machineMay: holdsMachineMay(auth.storage),
			store: {
				put: hold => storage.plannerHolds.put(leaseB, hold),
				delete: async id => void await storage.plannerHolds.delete(leaseB, id),
			},
		});
		await attachments.restore(await storage.plannerHolds.list());
		expect(attachments.status(channel.id)).toEqual({ state: "attached", login: "member" });
		expect(attachments.attached(channel.id)).toBe(false);
		let second = linkServer(
			{ ...auth, sessions } as never,
			2_000,
			undefined,
			2_000,
			undefined,
			restartedPlanners,
			{
				attachments,
			},
		);
		cleanups.push(second.stop);

		// Its requester's browser reconnects to the new process, as it does after a deploy: their
		// Planner rests on their sign-in.
		await sessions.authenticate(
			new Request(auth.config.origin, { headers: { cookie: cookies.get("member")! } }),
		);
		// Its backend reconnects with the credential it was issued, which the connector need not renew.
		let backend = await rawLink(second.url, body.token, "resumable-sessions, restart-notice");
		backend.send({ type: "attach", version: AGENT_VERSION, document: channel.id });
		await backend.next("attached");
		backend.send({ type: "resume", sessions: [{ session: sessionId, requests: [] }] });
		expect(await backend.next("resumed")).toEqual({
			type: "resumed",
			sessions: [{ session: sessionId, requests: [] }],
		});
		expect(attachments.attached(channel.id)).toBe(true);
		let owner = (await storage.channels.readAgent(channel.id, new Date()))!.agent!.ownerSessionId;
		expect(owner).toBeDefined();
		expect(owner).not.toBe(oldLogin);
		expect(await sessions.resolve(owner!)).toBeDefined();
		for (
			let deadline = Date.now() + 2_000;
			(await storage.plannerHolds.get(channel.id)) && Date.now() < deadline;
		) {
			await Bun.sleep(5);
		}
		expect(await storage.plannerHolds.get(channel.id)).toBeUndefined();
		backend.socket.close();
	});

	it("keeps no token, only the digest of a credential, and writes it before handing the credential out", async () => {
		let { pair, credential, channel, storage, planners } = await machineServer();
		let member = await pair("member", "U_member");
		let { body } = await credential(member.token, channel.id);
		let digest = new Uint8Array(new Bun.CryptoHasher("sha256").update(body.token).digest());
		expect(await storage.plannerCredentials.find(digest, new Date())).toMatchObject({
			machineId: member.machine.id,
			channelId: channel.id,
		});
		expect(await storage.plannerCredentials.find(new TextEncoder().encode(body.token), new Date()))
			.toBeUndefined();

		let put = storage.plannerCredentials.put.bind(storage.plannerCredentials);
		storage.plannerCredentials.put = async () => {
			throw new Error("the database is unavailable");
		};
		try {
			await expect(planners.issue(member.machine, channel.id, "U_member")).rejects.toThrow(
				"unavailable",
			);
		} finally {
			storage.plannerCredentials.put = put;
		}
	});

	it("a delayed machine token replacement leaves the new Planner's active login attached", async () => {
		let { machines, storage, sessions, planners, pair, credential, channel, server } =
			await machineServer({ persistent: true });
		let { machine } = await pair("member", "U_member");
		let oldLogin = (await planners.login({ machine, requester: "U_member" }))!;
		expect(sessions.isLive(oldLogin)).toBe(true);
		let remove = storage.plannerCredentials.deleteReplaced.bind(storage.plannerCredentials);
		let end = sessions.end.bind(sessions);
		let entered = Promise.withResolvers<void>();
		let release = Promise.withResolvers<void>();
		let ended = Promise.withResolvers<void>();
		storage.plannerCredentials.deleteReplaced = async (...args) => {
			entered.resolve();
			await release.promise;
			return remove(...args);
		};
		sessions.end = async id => {
			try {
				await end(id);
			} finally {
				if (id === oldLogin) ended.resolve();
			}
		};
		try {
			let replacement = await machines.issueToken({ ...machine, tokenIssuedAt: new Date(0) });
			if (!("token" in replacement)) throw new Error("the replacement token was not issued");
			let next = await machines.authenticate(replacement.token);
			await entered.promise;
			let { body } = await credential(replacement.token, channel.id);
			let link = await rawLink(server.url, body.token);
			cleanups.push(() => link.socket.close());
			link.send({ type: "attach", version: AGENT_VERSION, document: channel.id });
			await link.next("attached");
			let freshLogin = (await planners.login({ machine: next, requester: "U_member" }))!;
			expect(freshLogin).not.toBe(oldLogin);
			release.resolve();
			await ended.promise;
			await Bun.sleep(0);
			expect(sessions.isLive(oldLogin)).toBe(false);
			expect(sessions.isLive(freshLogin)).toBe(true);
			expect(server.attachments.attached(channel.id)).toBe(true);
		} finally {
			release.resolve();
			storage.plannerCredentials.deleteReplaced = remove;
			sessions.end = end;
		}
	});

	it("does not hand out a Planner login after its machine token was replaced", async () => {
		let { machines, sessions, planners, pair } = await machineServer({ persistent: true });
		let { machine } = await pair("member", "U_member");
		let holder = { machine, requester: "U_member" };
		let delegate = sessions.delegate.bind(sessions);
		let reached = Promise.withResolvers<void>();
		let release = Promise.withResolvers<void>();
		sessions.delegate = async (...args) => {
			sessions.delegate = delegate;
			reached.resolve();
			await release.promise;
			return delegate(...args);
		};
		try {
			let old = planners.login(holder).then(id => id, error => error);
			await reached.promise;
			let replacement = await machines.issueToken({ ...machine, tokenIssuedAt: new Date(0) });
			if (!("token" in replacement)) throw new Error("the replacement token was not issued");
			let next = await machines.authenticate(replacement.token);
			let fresh = await planners.login({ machine: next, requester: "U_member" });
			release.resolve();
			expect(await old).toMatchObject({ code: "machine-revoked" });
			await expect(planners.login(holder)).rejects.toMatchObject({ code: "machine-revoked" });
			expect(sessions.isLive(fresh!)).toBe(true);
		} finally {
			release.resolve();
			sessions.delegate = delegate;
		}
	});

	it("refuses, in a new process too, a credential that expired, was withdrawn, or whose machine ended", async () => {
		let { pair, credential, channel, machines, sessions, storage, auth, planners, time, lease } =
			await machineServer();
		let member = await pair("member", "U_member");
		let otherDocument = await storage.channels.create({
			id: crypto.randomUUID(),
			repositoryId: "R_score",
			repositoryOwner: "octo-org",
			repositoryName: "score",
			title: "Other document",
			createdBy: "U_member",
			now: new Date(),
		});
		let other = await pair("member", "U_member", otherDocument.id);
		let process = () =>
			new MachinePlanners({
				machines,
				sessions,
				storage,
				lease: () => lease,
				machineMay: storedMachineMay(storage.machines),
				github: auth.github,
				config: auth.config,
				clock: () => new Date(Date.now() + time.offsetMs),
			});
		let expired = (await credential(member.token, channel.id)).body.token;
		let withdrawn = (await credential(member.token, channel.id)).body.token;
		let revoked = (await credential(other.token, otherDocument.id)).body.token;
		let live = (await credential(member.token, channel.id)).body.token;

		await planners.withdraw(member.machine.id, crypto.randomUUID());
		expect(await process().redeem(withdrawn)).toMatchObject({ channelId: channel.id });
		await planners.withdraw(member.machine.id, channel.id);
		expect(await process().redeem(withdrawn)).toBeUndefined();
		expect(await process().redeem(live)).toBeUndefined();
		// A credential names the machine that was given it and no other.
		expect(await process().redeem(revoked)).toMatchObject({ machine: { id: other.machine.id } });

		await machines.revokePool(other.machine.id);
		expect(await process().redeem(revoked)).toBeUndefined();
		await Bun.sleep(20);
		expect(
			await storage.plannerCredentials.find(
				new Uint8Array(new Bun.CryptoHasher("sha256").update(revoked).digest()),
				new Date(),
			),
		).toBeUndefined();

		time.offsetMs = 15 * 60_000 + 1;
		expect(await process().redeem(expired)).toBeUndefined();
	});
});

/** The status an agent connection's upgrade gets with `credential`: 101 when it opens. */
async function upgrade(url: string, credential: string) {
	return (await upgradeRequest(url, { authorization: `Bearer ${credential}` })).status;
}

async function until(check: () => boolean, ms = 4_000) {
	for (let deadline = Date.now() + ms; Date.now() < deadline; await Bun.sleep(5)) {
		if (check()) return;
	}
	throw new Error("the condition did not hold in time");
}

/**
 * A pool machine's Planner backend, attached with its credential and offering
 * `resumable-sessions`, with a question open, whose link then drops.
 */
async function parkedMachine() {
	let m = await machineServer();
	let member = await m.pair("member", "U_member");
	let issued = await m.credential(member.token, m.channel.id);
	let f = await hostInputRoom();
	cleanups.push(f.close);
	let raw = await rawLink(m.server.url, issued.body.token, "resumable-sessions");
	raw.send({ type: "attach", version: AGENT_VERSION, document: m.channel.id });
	await raw.next("attached");
	let planner: RemotePlanner = { channelId: m.channel.id, isolated: false };
	planner.humanInput = report => createHumanInput(f.room, report);
	let sessionId = crypto.randomUUID();
	let opening = createRemoteAdapter(() => ({ link: m.server.links.at(-1)!, planner })).doStart({
		sessionId,
		sandboxSession: {
			defaultWorkingDirectory: "/tmp",
			async run() {
				return { exitCode: 0, stdout: "", stderr: "" };
			},
			async destroy() {},
		} as never,
		sessionWorkDir: "/tmp",
	});
	let start = await raw.next("start");
	raw.send({ type: "started", session: start.session });
	let session = await opening;
	cleanups.push(() => session.doDestroy());
	raw.send({
		type: "input-request",
		request: "ask-1",
		session: sessionId,
		input: { method: "confirm", title: "Ship?", message: "Now." },
	});
	let [card] = await f.cards(1);
	raw.socket.close();
	await raw.closed;
	await until(() => m.server.links.length === 0);
	expect(m.server.attachments.status(m.channel.id)).toEqual({
		state: "disconnected",
		login: "member",
	});
	return {
		...m,
		member,
		f,
		sessionId,
		card: card!,
		status: () => f.plan.records.get(card!.id)?.status,
		token: issued.body.token,
	};
}

describe("a pool machine's Planner whose link dropped with its work kept", () => {
	it("resumes with a fresh credential long after the first one expired, and receives the answer given meanwhile", async () => {
		let p = await parkedMachine();
		await p.f.answer(p.card.id, [0]);
		// 16 minutes on: the credential the backend was launched with no longer opens a link.
		p.time.offsetMs = 16 * 60_000;
		expect(await upgrade(p.server.url, p.token)).toBe(401);
		// The connector replaced it in the token file; the backend reads that and attaches again.
		let fresh = await p.credential(p.member.token, p.channel.id);
		expect(fresh.status).toBe(200);
		expect(fresh.body.token).not.toBe(p.token);
		let next = await rawLink(p.server.url, fresh.body.token, "resumable-sessions");
		cleanups.push(() => next.socket.close());
		next.send({ type: "attach", version: AGENT_VERSION, document: p.channel.id });
		expect((await next.next("attached")).features).toEqual(["resumable-sessions"]);
		next.send({ type: "resume", sessions: [{ session: p.sessionId, requests: ["ask-1"] }] });
		expect(await next.next("resumed")).toEqual({
			type: "resumed",
			sessions: [{ session: p.sessionId, requests: ["ask-1"] }],
		});
		expect(await next.next("input-result")).toMatchObject({ request: "ask-1", status: "answered" });
	});

	it("ends the hold while keeping the Decision open when Chopin moves the document's Planner off its machine", async () => {
		let p = await parkedMachine();
		await p.server.attachments.stopMachine(
			p.channel.id,
			p.member.machine.id,
			"moved off",
		);
		await until(() => Store.get(p.f.plan.questions, p.card.id)?.awaited === undefined);
		expect(p.status()).toBe("open");
		expect(plannerToActOn(
			p.f.plan.records.get(p.card.id)!,
			Store.get(p.f.plan.questions, p.card.id)!,
		)).toBe(true);
		expect(p.server.attachments.status(p.channel.id)).toEqual({ state: "none" });
	});

	it("ends the hold while keeping the Decision open when the machine is unpaired, and neither its old credential nor a new one is accepted", async () => {
		let p = await parkedMachine();
		await p.machines.revokePool(p.member.machine.id);
		await until(() => Store.get(p.f.plan.questions, p.card.id)?.awaited === undefined);
		expect(p.status()).toBe("open");
		expect(plannerToActOn(
			p.f.plan.records.get(p.card.id)!,
			Store.get(p.f.plan.questions, p.card.id)!,
		)).toBe(true);
		expect(p.server.attachments.status(p.channel.id)).toEqual({ state: "none" });
		expect(await upgrade(p.server.url, p.token)).toBe(401);
		expect(await p.credential(p.member.token, p.channel.id))
			.toMatchObject({ status: 401, body: { error: "machine-revoked" } });
	});

	it("keeps the hold and its Decision when an app of the same account attaches whose grant ends while its sign-in is checked", async () => {
		let p = await parkedMachine();
		let origin = p.auth.config.origin;
		let agent = `${origin}/api/v1/agent`;
		let ended = new Set<string>();
		let person = {
			grantId: "G_app",
			sessionId: "S_approved",
			user: { id: "U_member", login: "member", avatarUrl: "" },
			githubToken: MEMBER_TOKEN,
			scopes: ["planner:attach"],
		};
		let standing = (grantId: string, resource: string) =>
			grantId === "G_app" && resource === agent && !ended.has(grantId) ? person : undefined;
		Object.assign(p.auth, {
			oauth: {
				resource: `${origin}/mcp`,
				metadata: `${origin}/.well-known/oauth-protected-resource/mcp`,
				agent: {
					resource: agent,
					metadata: `${origin}/.well-known/oauth-protected-resource/api/v1/agent`,
				},
				accept: async (token: string, resource: string) =>
					token === "chopin_at_app" ? standing("G_app", resource) : undefined,
				current: async (grantId: string, resource: string) => standing(grantId, resource),
				signingOut: async () => {},
				sweep: async () => 0,
				serveExchange: () => {},
			},
		});
		// Its sign-in is checked as the attach is about to take the document; the grant ends then.
		let allowed = p.auth.admission.allowed.bind(p.auth.admission);
		p.auth.admission.allowed = async (token: string, userId?: string) => {
			ended.add("G_app");
			return await allowed(token, userId as never);
		};
		let app = await rawLink(p.server.url, "chopin_at_app", "resumable-sessions");
		cleanups.push(() => app.socket.close());
		app.send({ type: "attach", version: AGENT_VERSION, document: p.channel.id });
		expect(await app.next("refused")).toMatchObject({ code: "access-revoked" });
		expect(p.server.attachments.status(p.channel.id)).toEqual({
			state: "disconnected",
			login: "member",
		});
		expect(p.status()).toBe("open");
	});

	it("keeps the hold and its Decision when an app of the same account disconnects while its grant is read to take the document", async () => {
		let p = await parkedMachine();
		let origin = p.auth.config.origin;
		let agent = `${origin}/api/v1/agent`;
		let ended = new Set<string>();
		let reads = 0;
		let held = Promise.withResolvers<void>();
		let person = {
			grantId: "G_app",
			sessionId: "S_approved",
			user: { id: "U_member", login: "member", avatarUrl: "" },
			githubToken: MEMBER_TOKEN,
			scopes: ["planner:attach"],
		};
		let standing = (grantId: string, resource: string) =>
			grantId === "G_app" && resource === agent && !ended.has(grantId) ? person : undefined;
		Object.assign(p.auth, {
			oauth: {
				resource: `${origin}/mcp`,
				metadata: `${origin}/.well-known/oauth-protected-resource/mcp`,
				agent: {
					resource: agent,
					metadata: `${origin}/.well-known/oauth-protected-resource/api/v1/agent`,
				},
				accept: async (token: string, resource: string) =>
					token === "chopin_at_app" ? standing("G_app", resource) : undefined,
				current: async (grantId: string, resource: string) => {
					// Its checks before the document's queue read the grant four times; the fifth, in the
					// queue before the hold is ended, waits.
					if (++reads === 5) await held.promise;
					return standing(grantId, resource);
				},
				signingOut: async () => {},
				sweep: async () => 0,
				serveExchange: () => {},
			},
		});
		// The attach's own end, whatever it decides, is what the checks below wait for.
		let attachments = p.server.attachments;
		let attach = attachments.attach.bind(attachments);
		let decided = Promise.withResolvers<void>();
		attachments.attach = (request, link) => {
			let outcome = attach(request, link);
			void outcome.then(() => decided.resolve(), () => decided.resolve());
			return outcome;
		};
		let app = await rawLink(p.server.url, "chopin_at_app", "resumable-sessions");
		app.send({ type: "attach", version: AGENT_VERSION, document: p.channel.id });
		await until(() => reads >= 5);
		app.socket.close();
		await app.closed;
		// The server has heard the app's connection close before its grant read answers.
		await until(() => p.server.sockets.length === 0);
		held.resolve();
		await decided.promise;
		expect(p.server.attachments.status(p.channel.id)).toEqual({
			state: "disconnected",
			login: "member",
		});
		expect(p.status()).toBe("open");
	});

	it("ends the hold while keeping the Decision open when the same account attaches with its browser sign-in", async () => {
		let p = await parkedMachine();
		let browser = await rawLink(p.server.url, MEMBER_TOKEN, "resumable-sessions");
		cleanups.push(() => browser.socket.close());
		browser.send({ type: "attach", version: AGENT_VERSION, document: p.channel.id });
		await browser.next("attached");
		await until(() => Store.get(p.f.plan.questions, p.card.id)?.awaited === undefined);
		expect(p.status()).toBe("open");
		expect(plannerToActOn(
			p.f.plan.records.get(p.card.id)!,
			Store.get(p.f.plan.questions, p.card.id)!,
		)).toBe(true);
	});
});
