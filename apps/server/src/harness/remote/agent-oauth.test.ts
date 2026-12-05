import { afterEach, describe, expect, it } from "bun:test";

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

import type { OAuthPerson, OAuthServer } from "../../oauth/server";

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
function grants() {
	let issued = new Map([
		[AGENT_TOKEN, { grantId: "G_agent", resource: AGENT, scopes: ["planner:attach"] }],
		[MCP_TOKEN, { grantId: "G_mcp", resource: MCP, scopes: ["documents:read"] }],
		[NO_SCOPE_TOKEN, { grantId: "G_unscoped", resource: AGENT, scopes: [] as string[] }],
	]);
	let ended = new Set<string>();
	let state = { githubToken: MEMBER_TOKEN, userId: "U_member", accepted: 0, read: 0 };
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
			let found = issued.get(token);
			if (!found || found.resource !== resource || ended.has(found.grantId)) return undefined;
			return person(found.grantId, found.scopes);
		},
		async current(grantId, resource) {
			state.read++;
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

async function setup(options: { revalidateEveryMs?: number; deny?: boolean } = {}) {
	let base = await linkAuth();
	let issued = grants();
	let auth = Object.assign(base.auth, {
		oauth: issued.oauth,
		config: { ...base.auth.config, ...(options.deny ? { refuseAgentGitHubBearer: true } : {}) },
	});
	let granted = new GrantedLinks();
	let server = linkServer(auth, 2_000, options.revalidateEveryMs, 2_000, undefined, undefined, {
		granted,
	});
	stops.push(() => server.stop());
	return { ...base, ...issued, server, granted };
}

async function attached(url: string, token: string, document: string) {
	let raw = await rawLink(url, token);
	raw.send({ type: "attach", version: AGENT_VERSION, document });
	await raw.next("attached");
	return raw;
}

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
