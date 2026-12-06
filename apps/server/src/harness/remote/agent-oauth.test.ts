import { afterEach, describe, expect, it, setSystemTime, spyOn } from "bun:test";

import { AGENT_VERSION } from "@chopin/agent-link";

import { GrantedLinks } from "./endpoint";
import {
	linkAuth,
	linkServer,
	MEMBER_TOKEN,
	rawLink,
	RIVAL_TOKEN,
	upgradeRequest,
} from "../../testing/agent-link";

import { AuthorizationPending, TokenCheckUnavailable } from "../../oauth/server";
import type { OAuthPerson, OAuthServer } from "../../oauth/server";
import type { MachinePlanners } from "./machine-planners";

const ORIGIN = "https://chopin.test";
const MCP = `${ORIGIN}/mcp`;
const AGENT = `${ORIGIN}/api/v1/agent`;
const AGENT_METADATA = `${ORIGIN}/.well-known/oauth-protected-resource/api/v1/agent`;
const AGENT_TOKEN = "chopin_at_agent";
const MCP_TOKEN = "chopin_at_mcp";
const NO_SCOPE_TOKEN = "chopin_at_unscoped";

/**
 * Chopin's authorization server as the agent link sees it: three access tokens, each issued from one
 * grant at one resource. A grant acts for the member through their held login, whose GitHub token is
 * `githubToken`, until the test ends it.
 */
function grants(delayMs = 0) {
	let issued = new Map([
		[AGENT_TOKEN, { grantId: "G_agent", resource: AGENT, scopes: ["planner:attach"] }],
		[MCP_TOKEN, { grantId: "G_mcp", resource: MCP, scopes: ["documents:read"] }],
		[NO_SCOPE_TOKEN, { grantId: "G_unscoped", resource: AGENT, scopes: [] as string[] }],
	]);
	let ended = new Set<string>();
	let state = {
		githubToken: MEMBER_TOKEN,
		userId: "U_member",
		accepted: 0,
		read: 0,
		delayMs,
		pending: false,
		storageDown: false,
	};
	let person = (grantId: string, scopes: string[]): OAuthPerson => ({
		grantId,
		sessionId: "S_approved",
		user: { id: state.userId, login: "member", avatarUrl: "" },
		githubToken: state.githubToken,
		scopes,
	});
	let oauth: OAuthServer = {
		resource: MCP,
		metadata: `${ORIGIN}/.well-known/oauth-protected-resource/mcp`,
		agent: { resource: AGENT, metadata: AGENT_METADATA },
		async accept(token, resource = MCP) {
			state.accepted++;
			if (state.pending) throw new AuthorizationPending();
			if (state.storageDown) throw new TokenCheckUnavailable();
			let found = issued.get(token);
			if (!found || found.resource !== resource || ended.has(found.grantId)) return undefined;
			return person(found.grantId, found.scopes);
		},
		async current(grantId, resource) {
			state.read++;
			if (state.delayMs) await Bun.sleep(state.delayMs);
			let found = [...issued.values()].find(value => value.grantId === grantId);
			if (!found || found.resource !== resource || ended.has(grantId)) return undefined;
			return person(grantId, found.scopes);
		},
		async signingOut() {},
		async sweep() {
			return 0;
		},
		serveExchange() {},
	};
	return { oauth, ended, state };
}

let stops: Array<() => unknown> = [];
afterEach(async () => {
	for (let stop of stops.splice(0)) await stop();
});

async function setup(
	options: {
		planners?: MachinePlanners;
		revalidateEveryMs?: number;
		deny?: boolean;
		checkMs?: number;
		catalogChanged?: () => void;
		gateTimeoutMs?: number;
		pendingTimeoutMs?: number;
		authorityTimeoutMs?: number;
	} = {},
) {
	let base = await linkAuth();
	let issued = grants(options.checkMs);
	let auth = Object.assign(base.auth, {
		oauth: issued.oauth,
		config: { ...base.auth.config, ...(options.deny ? { refuseAgentGitHubBearer: true } : {}) },
	});
	let granted = new GrantedLinks();
	let server = linkServer(
		auth,
		2_000,
		options.revalidateEveryMs,
		2_000,
		undefined,
		options.planners,
		{
			granted,
			...(options.catalogChanged ? { catalogChanged: options.catalogChanged } : {}),
			...(options.gateTimeoutMs === undefined ? {} : { gateTimeoutMs: options.gateTimeoutMs }),
			...(options.pendingTimeoutMs === undefined
				? {}
				: { pendingTimeoutMs: options.pendingTimeoutMs }),
			...(options.authorityTimeoutMs === undefined
				? {}
				: { options: { authorityTimeoutMs: options.authorityTimeoutMs } }),
		},
	);
	stops.push(() => server.stop());
	return { ...base, ...issued, server, granted };
}

async function attached(url: string, token: string, document: string, features?: string) {
	let raw = await rawLink(url, token, features);
	raw.send({ type: "attach", version: AGENT_VERSION, document });
	await raw.next("attached");
	return raw;
}

/** Starts a Planner session on the server's newest link, as its client `raw`, which says it started. */
async function holding(
	server: Awaited<ReturnType<typeof setup>>["server"],
	raw: Awaited<ReturnType<typeof rawLink>>,
	channelId: string,
) {
	let started = raw.next("start").then(start => {
		raw.send({ type: "started", session: start.session });
	});
	await server.links.at(-1)!.startSession("planner-session", { channelId, isolated: false });
	await started;
}

const RESUME = { type: "resume", sessions: [{ session: "planner-session", requests: [] }] };

/**
 * Counts the grant reads `oauth` answers and, at the read numbered `at`, acts as a test asks: the
 * grant ends first, or the read waits for `release`, or never answers. A check that also asks
 * admission reads the grant twice, before and after.
 */
function readsOf(oauth: OAuthServer, ended: Set<string>) {
	let current = oauth.current.bind(oauth);
	let count = 0;
	let plans = new Map<number, "end" | "hang" | Promise<unknown>>();
	oauth.current = async (grantId, resource) => {
		let plan = plans.get(++count);
		if (plan === "end") ended.add(grantId);
		else if (plan === "hang") await new Promise(() => {});
		else if (plan) await plan;
		return await current(grantId, resource);
	};
	return {
		get count() {
			return count;
		},
		at(read: number, plan: "end" | "hang" | Promise<unknown>) {
			plans.set(read, plan);
		},
	};
}

/** Waits, briefly, until `condition` holds. */
async function until(condition: () => boolean) {
	for (let tries = 0; !condition(); tries++) {
		if (tries > 200) throw new Error("condition never held");
		await Bun.sleep(10);
	}
}

/** A promise a test settles when it chooses. */
function gate() {
	let open!: () => void;
	let opened = new Promise<void>(resolve => (open = resolve));
	return { open, opened };
}

/**
 * A session on the server's newest link, as its client `raw`, with a question it asked still open:
 * what a link that drops keeps for its client to resume.
 */
async function asking(
	server: Awaited<ReturnType<typeof setup>>["server"],
	raw: Awaited<ReturnType<typeof rawLink>>,
	channelId: string,
) {
	let link = server.links.at(-1)!;
	let started = raw.next("start").then(start => {
		raw.send({ type: "started", session: start.session });
	});
	// Members see the question and nobody answers it: it waits as long as the test runs.
	let unanswered = (...args: unknown[]) =>
		new Promise((_, reject) => {
			let { signal } = args.at(-1) as { signal: AbortSignal };
			signal.addEventListener("abort", () => reject(signal.reason), { once: true });
		});
	await link.startSession("planner-session", {
		channelId,
		isolated: false,
		humanInput: () =>
			({
				confirm: unanswered,
				select: unanswered,
				input: unanswered,
				editor: unanswered,
				questionnaire: unanswered,
			}) as never,
	});
	await started;
	raw.send({
		type: "input-request",
		request: "ask-1",
		session: "planner-session",
		input: { method: "confirm", title: "Trust the toolchain?", message: "Its checks pass." },
	});
	await until(() => link.waiting);
}

const RESUME_ASKING = {
	type: "resume",
	sessions: [{ session: "planner-session", requests: ["ask-1"] }],
};

describe("the agent link as a protected resource", () => {
	it("challenges a request with no token with its own resource metadata and scope", async () => {
		let { server } = await setup();
		let refused = await upgradeRequest(server.url);
		expect(refused.status).toBe(401);
		expect(refused.headers.get("www-authenticate")).toBe(
			`Bearer realm="${ORIGIN}", resource_metadata="${AGENT_METADATA}", scope="planner:attach"`,
		);
	});

	it("attaches with a token issued for the agent link, reading GitHub with the person's held login", async () => {
		let { server, channel } = await setup();
		let raw = await attached(server.url, AGENT_TOKEN, channel.id);
		expect(server.links.map(link => link.channelId)).toEqual([channel.id]);
		raw.socket.close();
	});

	it("asks an app to come back later while GitHub's answer about its person is pending", async () => {
		let { server, state } = await setup();
		state.pending = true;
		let held = await upgradeRequest(server.url, { authorization: `Bearer ${AGENT_TOKEN}` });
		expect(held.status).toBe(503);
		expect(held.headers.get("retry-after")).toBe("60");
		expect(server.links).toEqual([]);
	});

	it("asks an app to come back later when storage doesn't answer while its token is checked", async () => {
		let { server, state, channel } = await setup();
		state.storageDown = true;
		let held = await upgradeRequest(server.url, { authorization: `Bearer ${AGENT_TOKEN}` });
		expect(held.status).toBe(503);
		expect(held.headers.get("retry-after")).toBe("5");
		expect(held.headers.get("www-authenticate")).toBeNull();
		expect(server.links).toEqual([]);
		state.storageDown = false;
		let raw = await attached(server.url, AGENT_TOKEN, channel.id);
		expect(server.links.map(link => link.channelId)).toEqual([channel.id]);
		raw.socket.close();
	});

	it("refuses a token issued for /mcp, and one without planner:attach", async () => {
		let { server } = await setup();
		let mcp = await upgradeRequest(server.url, { authorization: `Bearer ${MCP_TOKEN}` });
		expect(mcp.status).toBe(401);
		let header = mcp.headers.get("www-authenticate")!;
		expect(header).toStartWith(
			`Bearer realm="${ORIGIN}", resource_metadata="${AGENT_METADATA}", error="invalid_token"`,
		);
		expect(header).not.toContain(MCP_TOKEN);
		let unscoped = await upgradeRequest(server.url, { authorization: `Bearer ${NO_SCOPE_TOKEN}` });
		expect(unscoped.status).toBe(403);
		expect(unscoped.headers.get("www-authenticate")).toContain(
			`error="insufficient_scope", scope="planner:attach"`,
		);
		expect(server.links).toEqual([]);
	});

	it("refuses a Planner credential that has expired or isn't valid, saying to read the renewed one", async () => {
		// Storage holds no live credential for it: one past its 15 minutes, withdrawn, or never issued.
		let planners = { redeem: async () => undefined } as unknown as MachinePlanners;
		let { server } = await setup({ planners });
		let credential = `chopin_p_${"x".repeat(43)}`;
		let refused = await upgradeRequest(server.url, { authorization: `Bearer ${credential}` });
		expect(refused.status).toBe(401);
		let header = refused.headers.get("www-authenticate")!;
		expect(header).toStartWith(
			`Bearer realm="${ORIGIN}", resource_metadata="${AGENT_METADATA}", error="invalid_token"`,
		);
		expect(header).toContain("CHOPIN_PLANNER_TOKEN_FILE");
		expect(header).not.toContain(credential);
		expect(await refused.text()).toBe(
			"This Planner credential has expired or isn't valid any more. Read CHOPIN_PLANNER_TOKEN_FILE "
				+ "again and connect with the credential in it.",
		);
		expect(server.links).toEqual([]);
	});

	it("logs refused Planner credentials at most once a minute of elapsed time, with how many, and never the credential", async () => {
		let planners = { redeem: async () => undefined } as unknown as MachinePlanners;
		let { server } = await setup({ planners });
		let credential = `chopin_p_${"y".repeat(43)}`;
		let lines: string[] = [];
		let warn = spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
			lines.push(args.join(" "));
		});
		let refusedLines = () =>
			lines.filter(line => line.includes("Planner link(s) whose credential"));
		let refuse = () => upgradeRequest(server.url, { authorization: `Bearer ${credential}` });
		// The run's own Planner credentials, which have logged nothing yet, whatever other tests did.
		let elapsed = performance.now();
		let monotonic = spyOn(performance, "now").mockImplementation(() => elapsed);
		let wall = Date.now();
		try {
			// A backend retrying a dead credential: three attempts within the minute, one line.
			for (let attempt = 0; attempt < 3; attempt++) await refuse();
			expect(refusedLines()).toHaveLength(1);
			expect(refusedLines()[0]).toContain("refused 1 Planner link(s)");
			// The wall clock jumps two minutes ahead, though no time passed: still no second line.
			setSystemTime(new Date(wall + 2 * 60_000));
			await refuse();
			expect(refusedLines()).toHaveLength(1);
			// A minute on, though the wall clock was set back an hour, the next one says how many came since.
			setSystemTime(new Date(wall - 60 * 60_000));
			elapsed += 61_000;
			await refuse();
			expect(refusedLines()).toHaveLength(2);
			expect(refusedLines()[1]).toContain("refused 4 Planner link(s)");
			expect(lines.join("\n")).not.toContain(credential);
		} finally {
			setSystemTime();
			monotonic.mockRestore();
			warn.mockRestore();
		}
	});

	it("closes a link whose grant ended at its next five-minute check, reading the grant each time", async () => {
		let { server, channel, ended, state } = await setup({ revalidateEveryMs: 20 });
		let raw = await attached(server.url, AGENT_TOKEN, channel.id);
		let reads = state.read;
		await Bun.sleep(100);
		// The check reads the grant from storage each time: no cached answer keeps the link.
		expect(state.read).toBeGreaterThan(reads);
		expect(server.links).toHaveLength(1);
		ended.add("G_agent");
		expect(await raw.next("refused")).toMatchObject({ code: "access-revoked" });
		await raw.closed;
		expect(server.links).toEqual([]);
	});

	it("starts no session and no turn on a link whose grant ended, whenever the timed check is due", async () => {
		let { server, channel, ended } = await setup({ revalidateEveryMs: 60 * 60_000 });
		let raw = await attached(server.url, AGENT_TOKEN, channel.id);
		let started = raw.next("start").then(start => {
			raw.send({ type: "started", session: start.session });
		});
		let session = await server.links.at(-1)!.startSession("planner-session", {
			channelId: channel.id,
			isolated: false,
		});
		await started;
		ended.add("G_agent");
		// A turn reads the grant before it is sent: ended, so the turn never reaches the client.
		let turn = session.doPromptTurn({ prompt: "go on", skills: [], tools: [], emit: () => {} });
		await expect(Promise.resolve(turn)).rejects.toThrow();
		expect(raw.messages.filter(message => message.type === "turn")).toEqual([]);
		expect(await raw.next("refused")).toMatchObject({ code: "access-revoked" });
		await raw.closed;
	});

	it("starts no session on a link whose grant ended before it was asked to", async () => {
		let { server, channel, ended } = await setup({ revalidateEveryMs: 60 * 60_000 });
		let raw = await attached(server.url, AGENT_TOKEN, channel.id);
		ended.add("G_agent");
		await expect(
			server.links.at(-1)!.startSession("planner-session", {
				channelId: channel.id,
				isolated: false,
			}),
		).rejects.toThrow();
		expect(raw.messages.filter(message => message.type === "start")).toEqual([]);
		await raw.closed;
	});

	it("lets no document be attached once the grant the link opened with has ended", async () => {
		let { server, channel, ended } = await setup({ revalidateEveryMs: 60 * 60_000 });
		let raw = await rawLink(server.url, AGENT_TOKEN);
		ended.add("G_agent");
		raw.send({ type: "attach", version: AGENT_VERSION, document: channel.id });
		expect(await raw.next("refused")).toMatchObject({ code: "access-revoked" });
		await raw.closed;
		expect(server.links).toEqual([]);
	});

	it("lets no link take over a document's Planner once its grant has ended", async () => {
		let { server, channel, ended } = await setup({ revalidateEveryMs: 60 * 60_000 });
		let first = await attached(server.url, AGENT_TOKEN, channel.id, "resumable-sessions");
		let second = await attached(server.url, AGENT_TOKEN, channel.id, "resumable-sessions");
		ended.add("G_agent");
		second.send({ type: "resume", sessions: [] });
		expect(await second.next("refused")).toMatchObject({ code: "access-revoked" });
		await second.closed;
		// The earlier link was not displaced by a takeover nobody may make.
		expect(server.links).toHaveLength(1);
		expect(first.socket.readyState).toBe(WebSocket.OPEN);
		first.socket.close();
	});

	it("attaches nothing when the grant ends while the attach waits for the document", async () => {
		let { server, channel, ended, oauth } = await setup({ revalidateEveryMs: 60 * 60_000 });
		// An attach checks the grant before its lookups (reads 1 and 2), after them (3 and 4), and in
		// the document's queue last before it takes the Planner (5 and 6): the grant ends at read 5.
		let reads = readsOf(oauth, ended);
		reads.at(5, "end");
		let raw = await rawLink(server.url, AGENT_TOKEN);
		raw.send({ type: "attach", version: AGENT_VERSION, document: channel.id });
		expect(await raw.next("refused")).toMatchObject({ code: "access-revoked" });
		await raw.closed;
		expect(reads.count).toBe(5);
		expect(server.links).toEqual([]);
		expect(server.attachments.attached(channel.id)).toBe(false);
	});

	it("lets no takeover displace the earlier link when the grant ends while the takeover waits for the document", async () => {
		let { server, channel, ended, oauth } = await setup({ revalidateEveryMs: 60 * 60_000 });
		let first = await attached(server.url, AGENT_TOKEN, channel.id, "resumable-sessions");
		await holding(server, first, channel.id);
		let second = await attached(server.url, AGENT_TOKEN, channel.id, "resumable-sessions");
		// A takeover checks the grant as it starts (reads 1 and 2), and again in the document's queue
		// (3 and 4), last before it closes the earlier link: the grant ends between the two checks.
		let reads = readsOf(oauth, ended);
		reads.at(3, "end");
		second.send(RESUME);
		expect(await second.next("refused")).toMatchObject({ code: "access-revoked" });
		await second.closed;
		expect(reads.count).toBe(3);
		expect(server.links).toHaveLength(1);
		expect(first.socket.readyState).toBe(WebSocket.OPEN);
		first.socket.close();
	});

	it("takes nothing back on a resume whose grant can't be read in time", async () => {
		let { server, channel, state } = await setup({
			revalidateEveryMs: 60 * 60_000,
			gateTimeoutMs: 50,
		});
		let first = await attached(server.url, AGENT_TOKEN, channel.id, "resumable-sessions");
		await holding(server, first, channel.id);
		let second = await attached(server.url, AGENT_TOKEN, channel.id, "resumable-sessions");
		state.delayMs = 150;
		second.send(RESUME);
		// The takeover's own reads take their time; the resume's check of the grant may not.
		expect(await second.next("refused")).toMatchObject({ code: "unavailable" });
		await second.closed;
		expect(second.messages.filter(message => message.type === "resumed")).toEqual([]);
		first.socket.close();
	});

	it("ends a link whose frames pile up behind its takeover, taking none of them and displacing nothing", async () => {
		let { server, channel, state } = await setup({ revalidateEveryMs: 60 * 60_000 });
		let first = await attached(server.url, AGENT_TOKEN, channel.id, "resumable-sessions");
		await holding(server, first, channel.id);
		let second = await attached(server.url, AGENT_TOKEN, channel.id, "resumable-sessions");
		state.delayMs = 400;
		second.send(RESUME);
		for (let frame = 0; frame < 300; frame++) {
			second.send({ type: "input-cancel", request: `cancel-${frame}` });
		}
		expect(await second.next("refused")).toMatchObject({ code: "unavailable" });
		await second.closed;
		// The takeover, decided after the link ended, closes nothing.
		await Bun.sleep(2_000);
		expect(first.socket.readyState).toBe(WebSocket.OPEN);
		expect(server.links).toHaveLength(1);
		first.socket.close();
	});

	it("ends a link whose takeover takes too long, and the takeover, decided later, displaces nothing", async () => {
		let { server, channel, state } = await setup({
			revalidateEveryMs: 60 * 60_000,
			pendingTimeoutMs: 50,
		});
		let first = await attached(server.url, AGENT_TOKEN, channel.id, "resumable-sessions");
		await holding(server, first, channel.id);
		let second = await attached(server.url, AGENT_TOKEN, channel.id, "resumable-sessions");
		state.delayMs = 200;
		second.send(RESUME);
		expect(await second.next("refused")).toMatchObject({ code: "unavailable" });
		await second.closed;
		await Bun.sleep(800);
		expect(first.socket.readyState).toBe(WebSocket.OPEN);
		expect(server.links).toHaveLength(1);
		first.socket.close();
	});

	it("attaches nothing when the grant ends while the person's admission is checked in the document's queue", async () => {
		let { server, channel, ended, auth, oauth } = await setup({ revalidateEveryMs: 60 * 60_000 });
		let admission = auth.admission;
		let reads = readsOf(oauth, ended);
		// Admission is asked by each attach check and by the document's lookup, the fourth time in the
		// document's queue: the grant ends while it is.
		let user = admission.user.bind(admission);
		let asked = 0;
		admission.user = async (token: string) => {
			if (++asked === 4) ended.add("G_agent");
			return await user(token);
		};
		let raw = await rawLink(server.url, AGENT_TOKEN);
		raw.send({ type: "attach", version: AGENT_VERSION, document: channel.id });
		expect(await raw.next("refused")).toMatchObject({ code: "access-revoked" });
		await raw.closed;
		expect(asked).toBe(4);
		// Refused by the grant read after that admission check: the sixth read, the last.
		expect(reads.count).toBe(6);
		expect(server.attachments.attached(channel.id)).toBe(false);
	});

	it("lets the document's next attach through when one's check of the grant in its queue never answers", async () => {
		let { server, channel, oauth, ended } = await setup({
			revalidateEveryMs: 60 * 60_000,
			authorityTimeoutMs: 100,
		});
		let reads = readsOf(oauth, ended);
		reads.at(5, "hang");
		let stuck = await rawLink(server.url, AGENT_TOKEN);
		stuck.send({ type: "attach", version: AGENT_VERSION, document: channel.id });
		expect(await stuck.next("refused")).toMatchObject({ code: "unavailable" });
		let next = await attached(server.url, AGENT_TOKEN, channel.id);
		expect(server.attachments.attached(channel.id)).toBe(true);
		next.socket.close();
	});

	it("keeps what a client sent after its resume behind it while the resume checks the grant", async () => {
		let { server, channel, oauth, ended } = await setup({ revalidateEveryMs: 60 * 60_000 });
		let first = await attached(server.url, AGENT_TOKEN, channel.id, "resumable-sessions");
		await asking(server, first, channel.id);
		let second = await attached(server.url, AGENT_TOKEN, channel.id, "resumable-sessions");
		// The takeover checks the grant twice (reads 1 to 4) and once more before it binds (5 and 6);
		// the resume's own check, read 7, waits.
		let reads = readsOf(oauth, ended);
		let held = gate();
		reads.at(7, held.opened);
		second.send(RESUME_ASKING);
		// A frame after the resume: taken before the resume settled, it would let the earlier link's
		// work go.
		second.send({ type: "input-cancel", request: "nothing" });
		await until(() => reads.count >= 7);
		held.open();
		expect(await second.next("resumed")).toMatchObject({
			sessions: [{ session: "planner-session", requests: ["ask-1"] }],
		});
		first.socket.close();
		second.socket.close();
	});

	it("leaves the earlier link's work for its client when a takeover runs past its deadline after closing that link", async () => {
		let { server, channel, oauth, ended } = await setup({
			revalidateEveryMs: 60 * 60_000,
			pendingTimeoutMs: 300,
		});
		let first = await attached(server.url, AGENT_TOKEN, channel.id, "resumable-sessions");
		await asking(server, first, channel.id);
		let second = await attached(server.url, AGENT_TOKEN, channel.id, "resumable-sessions");
		// The check before the takeover binds (read 5) waits past the deadline, after the earlier link
		// was closed.
		let reads = readsOf(oauth, ended);
		let held = gate();
		reads.at(5, held.opened);
		second.send(RESUME_ASKING);
		expect(await second.next("refused")).toMatchObject({ code: "unavailable" });
		held.open();
		await until(() => reads.count >= 6);
		await Bun.sleep(50);
		// The client comes back once more, and takes back what the earlier link ran.
		let third = await attached(server.url, AGENT_TOKEN, channel.id, "resumable-sessions");
		third.send(RESUME_ASKING);
		expect(await third.next("resumed")).toMatchObject({
			sessions: [{ session: "planner-session", requests: ["ask-1"] }],
		});
		first.socket.close();
		third.socket.close();
	});

	it("runs no host tool a turn asks for once the grant has ended mid-turn", async () => {
		let { server, channel, ended } = await setup({ revalidateEveryMs: 60 * 60_000 });
		let raw = await attached(server.url, AGENT_TOKEN, channel.id);
		let started = raw.next("start").then(start => {
			raw.send({ type: "started", session: start.session });
		});
		let session = await server.links.at(-1)!.startSession("planner-session", {
			channelId: channel.id,
			isolated: false,
		});
		await started;
		let events: Array<{ type: string }> = [];
		let sent = raw.next("turn");
		let control = await session.doPromptTurn({
			prompt: "go on",
			skills: [],
			tools: [],
			emit: event => events.push(event),
		});
		let done = Promise.resolve(control.done).then(() => "ended", (error: Error) => error.message);
		let { turn } = await sent;
		// While the grant stands, the call is taken and answered (here: no such host tool).
		raw.send({
			type: "host-tool-call",
			session: "planner-session",
			turn,
			toolCallId: "call-1",
			toolName: "read_document",
			input: "{}",
		});
		expect(await raw.next("host-tool-result")).toMatchObject({
			toolCallId: "call-1",
			isError: true,
		});
		ended.add("G_agent");
		raw.send({
			type: "host-tool-call",
			session: "planner-session",
			turn,
			toolCallId: "call-2",
			toolName: "read_document",
			input: "{}",
		});
		expect(await raw.next("refused")).toMatchObject({ code: "access-revoked" });
		await raw.closed;
		expect(raw.messages.filter(message => message.toolCallId === "call-2")).toEqual([]);
		expect(events.filter(event => event.type === "tool-call")).toEqual([]);
		expect(await done).toContain("disconnected");
	});

	it("takes the frames after a checked one in the order the client sent them", async () => {
		let { server, channel } = await setup({ revalidateEveryMs: 60 * 60_000, checkMs: 50 });
		let raw = await attached(server.url, AGENT_TOKEN, channel.id);
		let started = raw.next("start").then(start => {
			raw.send({ type: "started", session: start.session });
		});
		let session = await server.links.at(-1)!.startSession("planner-session", {
			channelId: channel.id,
			isolated: false,
		});
		await started;
		let sent = raw.next("turn");
		let control = await session.doPromptTurn({
			prompt: "go on",
			skills: [],
			tools: [],
			emit: () => {},
		});
		let turnDone = Promise.resolve(control.done).then(() => "ended", () => "failed");
		let { turn } = await sent;
		// The call waits on its check; the turn's end, sent right after, waits behind it.
		raw.send({
			type: "host-tool-call",
			session: "planner-session",
			turn,
			toolCallId: "call-1",
			toolName: "read_document",
			input: "{}",
		});
		raw.send({ type: "turn-end", session: "planner-session", turn, status: "finished" });
		// Taken within its turn, before the turn's end: had the end gone first, the call would find the
		// turn over.
		expect(await raw.next("host-tool-result")).toMatchObject({
			toolCallId: "call-1",
			output: { error: "read_document is not available in this turn." },
			isError: true,
		});
		expect(await turnDone).toBe("ended");
		raw.socket.close();
	});

	it("ends a link whose frames pile up behind a slow check, taking none of them", async () => {
		let { server, channel, state } = await setup({ revalidateEveryMs: 60 * 60_000 });
		let raw = await attached(server.url, AGENT_TOKEN, channel.id);
		state.delayMs = 1_000;
		raw.send({
			type: "input-request",
			request: "ask-1",
			session: "no-session",
			input: { method: "confirm", title: "Trust the toolchain?", message: "Its checks pass." },
		});
		for (let frame = 0; frame < 300; frame++) {
			raw.send({ type: "input-cancel", request: `cancel-${frame}` });
		}
		expect(await raw.next("refused")).toMatchObject({ code: "unavailable" });
		await raw.closed;
		expect(server.links).toEqual([]);
	});

	it("lets nothing through when a check of the grant takes too long", async () => {
		let { server, channel, state } = await setup({
			revalidateEveryMs: 60 * 60_000,
			gateTimeoutMs: 50,
		});
		let raw = await attached(server.url, AGENT_TOKEN, channel.id);
		state.delayMs = 1_000;
		raw.send({
			type: "input-request",
			request: "ask-1",
			session: "no-session",
			input: { method: "confirm", title: "Trust the toolchain?", message: "Its checks pass." },
		});
		expect(await raw.next("refused")).toMatchObject({ code: "unavailable" });
		await raw.closed;
		expect(raw.messages.filter(message => message.type === "input-result")).toEqual([]);
	});

	it("takes nothing a client sent after its detach while a check was pending", async () => {
		let reported = 0;
		let { server, channel } = await setup({
			revalidateEveryMs: 60 * 60_000,
			checkMs: 100,
			catalogChanged: () => reported++,
		});
		let raw = await attached(server.url, AGENT_TOKEN, channel.id, "capability-catalog");
		await Bun.sleep(50);
		let before = reported;
		raw.send({
			type: "input-request",
			request: "ask-1",
			session: "no-session",
			input: { method: "confirm", title: "Trust the toolchain?", message: "Its checks pass." },
		});
		raw.send({ type: "detach" });
		raw.send({ type: "capabilities", catalog: { commands: [] } });
		await raw.closed;
		await Bun.sleep(150);
		expect(reported).toBe(before);
		expect(server.links).toEqual([]);
	});

	it("rechecks a link at once when the login that approved its grant signs out here", async () => {
		let { server, channel, ended, granted } = await setup({ revalidateEveryMs: 60 * 60_000 });
		let raw = await attached(server.url, AGENT_TOKEN, channel.id);
		ended.add("G_agent");
		// Another login's sign-out leaves it: its grant was approved elsewhere.
		granted.ended("S_other");
		await Bun.sleep(50);
		expect(server.links).toHaveLength(1);
		granted.ended("S_approved");
		expect(await raw.next("refused")).toMatchObject({ code: "access-revoked" });
		await raw.closed;
	});

	it("rechecks every link of a person whose grants all ended, whichever login approved them", async () => {
		let { server, channel, ended, granted } = await setup({ revalidateEveryMs: 60 * 60_000 });
		let raw = await attached(server.url, AGENT_TOKEN, channel.id);
		ended.add("G_agent");
		granted.ended("S_other", "U_member");
		expect(await raw.next("refused")).toMatchObject({ code: "access-revoked" });
		await raw.closed;
	});

	it("rechecks every link of a person signed out everywhere with no login of theirs left", async () => {
		let { server, channel, ended, granted } = await setup({ revalidateEveryMs: 60 * 60_000 });
		let raw = await attached(server.url, AGENT_TOKEN, channel.id);
		ended.add("G_agent");
		granted.ended(undefined, "U_rival");
		await Bun.sleep(50);
		expect(server.links).toHaveLength(1);
		granted.ended(undefined, "U_member");
		expect(await raw.next("refused")).toMatchObject({ code: "access-revoked" });
		await raw.closed;
	});

	it("never moves a link to another person, even when its grant now names one", async () => {
		let { server, channel, state } = await setup({ revalidateEveryMs: 20 });
		let raw = await attached(server.url, AGENT_TOKEN, channel.id);
		state.userId = "U_rival";
		state.githubToken = RIVAL_TOKEN;
		expect(await raw.next("refused")).toMatchObject({ code: "access-revoked" });
		await raw.closed;
	});

	it("takes a person's GitHub token while allowed, and refuses it under AGENT_GITHUB_BEARER=deny", async () => {
		let allowed = await setup();
		let raw = await attached(allowed.server.url, MEMBER_TOKEN, allowed.channel.id);
		raw.socket.close();
		let denied = await setup({ deny: true });
		let refused = await upgradeRequest(denied.server.url, {
			authorization: `Bearer ${MEMBER_TOKEN}`,
		});
		expect(refused.status).toBe(401);
		expect(refused.headers.get("www-authenticate")).toContain(`error="invalid_token"`);
		expect(await refused.text()).toBe(
			"chopin.test no longer takes a GitHub token here. Update your client, then sign in to Chopin with it.",
		);
		// A token for the agent link still attaches there.
		let agent = await attached(denied.server.url, AGENT_TOKEN, denied.channel.id);
		agent.socket.close();
	});
});
