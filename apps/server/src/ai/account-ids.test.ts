/**
 * The id a launch's grant names the connection of the person's it stands for by (`account`), which
 * a client that offered `account-ids` keeps a model list it read by: the same for every launch of
 * the same connection, in every process of a deployment that keeps its key, and new once the person
 * connects, replaces or removes the provider.
 */
import { afterEach, expect, test } from "bun:test";

import { testLease } from "../storage/contract-support";
import { MemoryStorage } from "../storage/memory/adapter";
import { AiCredentials } from "./credentials";
import { handOut } from "./launches";
import { storedMachineMay } from "../testing/machine-may";

import type { AiProvider } from "@chopin/protocol/ai-credentials";
import type { AiCredentialsOptions } from "./credentials";

const OPENAI_KEY = "sk-mona-openai-key-0123456789";
const OTHER_OPENAI_KEY = "sk-mona-other-openai-key-0123456789";
const ANTHROPIC_KEY = "sk-ant-mona-anthropic-key-0123456789";
const COPILOT_TOKEN = "ghp_mona_copilot_token_0123456789";
const DEPLOYMENT_KEY = new Uint8Array(32).fill(7);

let servers: Array<{ stop: (force: boolean) => void }> = [];
afterEach(() => {
	for (let server of servers.splice(0)) server.stop(true);
});

/** A provider standing in for OpenAI and Anthropic, which takes every key it is asked to check. */
function provider(): string {
	let server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: () => Response.json({ data: [] }),
	});
	servers.push(server);
	return `http://127.0.0.1:${server.port}`;
}

/** Mona's and Hubot's AI accounts, where GitHub says every account has Copilot. */
async function world() {
	let storage = new MemoryStorage();
	for (let [id, login] of [["U_mona", "mona"], ["U_hubot", "hubot"]]) {
		await storage.users.put({ id: id!, login: login!, avatarUrl: "", now: new Date() });
	}
	let lease = await testLease(storage);
	let upstream = provider();
	let options = (key = DEPLOYMENT_KEY): AiCredentialsOptions => ({
		storage,
		machineMay: storedMachineMay(storage.machines),
		lease: () => lease,
		key,
		origin: "https://chopin.test",
		githubToken: async ({ userId }) => `ghu_${userId}`,
		copilotToken: async token => ({ token, expiresAt: Date.now() + 1_800_000, raw: true }),
		upstreams: { openai: upstream, anthropic: upstream },
	});
	let credentials = new AiCredentials(options());
	/** Each provider's account id in a launch for `userId`, by provider. */
	let accounts = async (userId = "U_mona", through = credentials) => {
		let launched = await through.launch({ userId, expiresAt: new Date(Date.now() + 3_600_000) });
		return Object.fromEntries(
			launched.grants.map(grant => [grant.provider, grant.account]),
		) as Partial<Record<AiProvider, string>>;
	};
	let key = (provider: AiProvider, secret: string, userId = "U_mona") =>
		credentials.connect(userId, provider, { kind: "api-key", secret });
	return { credentials, options, accounts, key };
}

test("names each connection by an opaque id that every launch, process and deployment with the same key gives it", async () => {
	let { credentials, options, accounts, key } = await world();
	await key("openai", OPENAI_KEY);
	await key("anthropic", ANTHROPIC_KEY);
	let first = await accounts();
	expect(Object.keys(first).sort()).toEqual(["anthropic", "github-copilot", "openai"]);
	for (let id of Object.values(first)) expect(id).toMatch(/^[A-Za-z0-9_-]{22}$/);
	expect(new Set(Object.values(first)).size).toBe(3);

	// Another launch, a renewal of a lasting one, and a process started since with the same key.
	expect(await accounts()).toEqual(first);
	expect(await accounts()).toEqual(first);
	expect(await accounts("U_mona", new AiCredentials(options()))).toEqual(first);

	// A deployment with another key names the same connections otherwise.
	let elsewhere = await accounts("U_mona", new AiCredentials(options(new Uint8Array(32).fill(8))));
	for (let [provider, id] of Object.entries(first)) {
		expect(elsewhere[provider as AiProvider]).not.toBe(id);
	}
	// Removing a provider leaves the others' ids as they were.
	await credentials.disconnect("U_mona", "anthropic");
	expect(await accounts()).toEqual({
		openai: first.openai,
		"github-copilot": first["github-copilot"],
	});
});

test("gives each person's connections ids of their own", async () => {
	let { accounts, key } = await world();
	await key("openai", OPENAI_KEY);
	await key("openai", OPENAI_KEY, "U_hubot");
	let mona = await accounts();
	let hubot = await accounts("U_hubot");
	expect(hubot.openai).not.toBe(mona.openai);
	expect(hubot["github-copilot"]).not.toBe(mona["github-copilot"]);
});

test("gives a key a new id once it is replaced, even by itself, or removed and connected again", async () => {
	let { credentials, accounts, key } = await world();
	let seen: string[] = [];
	let connected = async (connect: () => Promise<unknown>) => {
		await connect();
		let { openai } = await accounts();
		expect(seen).not.toContain(openai);
		seen.push(openai!);
	};
	await connected(() => key("openai", OPENAI_KEY));
	await connected(() => key("openai", OPENAI_KEY));
	await connected(() => key("openai", OTHER_OPENAI_KEY));
	await credentials.disconnect("U_mona", "openai");
	expect((await accounts()).openai).toBeUndefined();
	await connected(() => key("openai", OTHER_OPENAI_KEY));
	expect(seen).toHaveLength(4);
});

test("names Copilot through the person's GitHub sign-in as one account, saved or not, and a token they connect as another", async () => {
	let { credentials, accounts, key } = await world();
	let signIn = (await accounts())["github-copilot"];
	// HMAC-SHA256 of the person, provider and "github-sign-in" under a key derived from the
	// deployment's ("chopin:ai-account:v1"), as every release derives it, so a redeploy keeps it.
	expect(signIn).toBe("keoxygQbhs5ZHomZItLVvy");
	await credentials.connect("U_mona", "github-copilot", { kind: "github-sign-in" });
	expect((await accounts())["github-copilot"]).toBe(signIn);

	await key("github-copilot", COPILOT_TOKEN);
	let token = (await accounts())["github-copilot"];
	expect(token).not.toBe(signIn);
	await key("github-copilot", COPILOT_TOKEN);
	expect((await accounts())["github-copilot"]).not.toBe(token);

	await credentials.disconnect("U_mona", "github-copilot");
	expect((await accounts())["github-copilot"]).toBe(signIn);
});

test("hands each provider's id on only when asked, and never anything of the credential", async () => {
	let { credentials, key } = await world();
	await key("openai", OPENAI_KEY);
	await key("github-copilot", COPILOT_TOKEN);
	let input = { userId: "U_mona", expiresAt: new Date(Date.now() + 3_600_000) };

	// What a run on a machine, and a client that did not offer account-ids, is handed, as before.
	let plain = await handOut(credentials, input);
	for (let grant of plain.grants.providers) {
		expect(Object.keys(grant).sort()).toEqual([
			"baseUrl",
			"keyVariable",
			"placeholder",
			"provider",
		]);
	}

	let named = await handOut(credentials, input, { accounts: true });
	expect(named.grants.providers.map(grant => grant.provider)).toEqual(["github-copilot", "openai"]);
	for (let grant of named.grants.providers) {
		expect(grant.account).toMatch(/^[A-Za-z0-9_-]{22}$/);
	}
	let handed = JSON.stringify(named.grants);
	for (let secret of [OPENAI_KEY, COPILOT_TOKEN, "ghu_U_mona"]) {
		expect(handed).not.toContain(secret);
		expect(handed).not.toContain(Buffer.from(secret).toString("base64url"));
	}
});
