/**
 * A git proxy wired for tests: real git tokens signed by a test deployment's keys, a stand-in for
 * Chopin's server's access check that a test steers, installation tokens handed out by the fake
 * GitHub, and the proxy listening on a loopback port for a real git client.
 */

import { createPublicKey, type KeyObject } from "node:crypto";

import { McpTokens } from "../experiments/mcp-token";
import type { AccessContext, AccessDecision, GitAccessCheck } from "./access";
import { type FakeGitHub, fakeGitHub } from "./fake-github.test-fixtures";
import { LaunchLimits } from "./limits";
import { createGitProxy, type GitProxy, type GitProxyDeps } from "./server";
import { GitHubUpstream } from "./upstream";

export const ORIGIN = "https://chopin.example";
export const KEY = new Uint8Array(32).fill(7);

export type Harness = {
	github: FakeGitHub;
	/** The git audience's public keys the proxy verifies with. */
	keys: Map<string, KeyObject>;
	proxy: GitProxy;
	/** The proxy's loopback URL for repository `owner/name`. */
	url(fullName: string, suffix?: string): string;
	/** A git token for the launch, signed for `/git` unless `audience` says otherwise. */
	token(overrides?: Partial<Launch>, audience?: "git" | "mcp" | "ai"): string;
	/** What the access check answers next; the default admits the launch for its repository. */
	decide: (token: string) => AccessDecision;
	checked: string[];
	minted: { repositoryId: string; userId: string; permissions: string }[];
	logs: string[];
	/** How many requests reached the proxy with a gzipped body. */
	gzipped: number;
	stop(): void;
};

export type Launch = {
	machineId: string;
	documentId: string;
	credential: string;
	userId: string;
	expiresAt: number;
	machineToken: string;
};

export const CONTEXT: AccessContext = {
	launch: { kind: "planner", credential: "cred-digest" },
	machineId: "machine-1",
	userId: "user-1",
	documentId: "doc-1",
	repository: { id: "R_kgDOscore", owner: "octo-org", name: "score" },
};

export function gitPublicKeys(tokens: McpTokens): Map<string, KeyObject> {
	return new Map(
		tokens.publicKeys("git").map(({ id, x }) => [
			id,
			createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x }, format: "jwk" }),
		]),
	);
}

export function harness(overrides: Partial<GitProxyDeps> = {}): Harness {
	let github = fakeGitHub();
	let tokens = new McpTokens(KEY, ORIGIN);
	let keys = gitPublicKeys(tokens);
	let h: Harness;
	let access: GitAccessCheck = {
		async check(token) {
			h.checked.push(token);
			return h.decide(token);
		},
	};
	let proxy = createGitProxy({
		origin: ORIGIN,
		keys: () => keys,
		access,
		tokens: {
			async get(request) {
				h.minted.push({
					repositoryId: request.repositoryId,
					userId: request.userId,
					permissions: request.permissions,
				});
				return { token: github.token, expiresAt: Date.now() + 3_600_000 };
			},
			forget() {},
		},
		upstream: new GitHubUpstream({ gitBase: github.origin, apiBase: github.origin }),
		limits: new LaunchLimits(),
		log: line => h.logs.push(line),
		...overrides,
	});
	let server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		idleTimeout: 255,
		fetch(request) {
			if (request.headers.get("content-encoding") === "gzip") h.gzipped++;
			return proxy.fetch(request);
		},
	});
	h = {
		github,
		keys,
		proxy,
		url: (fullName, suffix = "") => `http://127.0.0.1:${server.port}/git/${fullName}${suffix}`,
		token(launch = {}, audience = "git") {
			return tokens.mint({
				kind: "planner",
				machineId: CONTEXT.machineId,
				documentId: CONTEXT.documentId,
				credential: "cred-digest",
				userId: CONTEXT.userId,
				expiresAt: Date.now() + 3_600_000,
				machineToken: "machine-token-hash",
				...launch,
			}, audience);
		},
		decide: () => ({ ok: true, context: CONTEXT }),
		checked: [],
		minted: [],
		logs: [],
		gzipped: 0,
		stop() {
			void server.stop(true);
			github.stop();
		},
	};
	return h;
}
