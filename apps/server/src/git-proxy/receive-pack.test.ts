import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MachineError } from "../auth/machines";
import { gitAccess, type GitAccessSources } from "../experiments/git-access";
import { registerGitProxyRoutes } from "../experiments/git-routes";
import { sweepStaleStagingRefs } from "../experiments/git-staging-sweep";
import { McpTokens } from "../experiments/mcp-token";
import { Router } from "../http/router";
import { userAndChannel } from "../storage/contract-support";
import { MemoryStorage } from "../storage/memory/adapter";
import type { Lease, StoredMachine } from "../storage/model";
import { RemoteGitAccess } from "./access";
import { type FakeGitHub, fakeGitHub } from "./fake-github.test-fixtures";
import { ProxyInstallationTokens } from "./installation-tokens";
import { InternalClient } from "./internal";
import { publicKeysOf } from "./main";
import { PushLimits } from "./push-limits";
import { EMPTY_PACK, encodeReceivePackHeader, joinBytes, ZERO_OID } from "./receive-pack-wire";
import { createReceivePackHandlers } from "./receive-pack";
import { RemoteDocumentRefs } from "./refs-client";
import { createGitProxy } from "./server";
import { GitHubUpstream } from "./upstream";
import { RestGitHubPushApi } from "./workflows";

const ORIGIN = "https://chopin.example";
const SECRET = "s".repeat(48);
const OP_KEY = new Uint8Array(32).fill(7);
const TOKEN_HASH = new Uint8Array(32).fill(3);
const REPO_NAME = "octo-org/score";

async function git(
	args: string[],
	cwd: string,
	token?: string,
): Promise<{ code: number; out: string; err: string }> {
	let full = token
		? ["-c", `http.extraHeader=Authorization: Bearer ${token}`, ...args]
		: args;
	let child = Bun.spawn(["git", ...full], {
		cwd,
		env: {
			PATH: process.env.PATH ?? "",
			HOME: cwd,
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_TERMINAL_PROMPT: "0",
		},
		stdout: "pipe",
		stderr: "pipe",
	});
	let [out, err, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	return { code, out, err };
}

async function commitFile(
	work: string,
	rel: string,
	content: string,
	message: string,
): Promise<string> {
	let full = join(work, rel);
	mkdirSync(full.slice(0, full.lastIndexOf("/")), { recursive: true });
	writeFileSync(full, content, "utf8");
	expect((await git(["add", rel], work)).code).toBe(0);
	expect(
		(await git(
			[
				"-c",
				"user.name=chopin-bot",
				"-c",
				"user.email=bot@chopin.example",
				"-c",
				"commit.gpgsign=false",
				"commit",
				"-q",
				"-m",
				message,
			],
			work,
		)).code,
	).toBe(0);
	return (await git(["rev-parse", "HEAD"], work)).out.trim();
}

describe("git proxy receive-pack end-to-end with real git push", () => {
	let github: FakeGitHub;
	let storage: MemoryStorage;
	let lease: Lease;
	let repositoryId: string;
	let docA: string;
	let docB: string;
	let mainServer: ReturnType<typeof Bun.serve>;
	let proxyServer: ReturnType<typeof Bun.serve>;
	let workRoot: string;
	let tokens = new McpTokens(new Uint8Array(32).fill(5), ORIGIN);
	let workflowEditsEnabled = false;
	let runKind: "build" | "spike" = "build";
	let baseBranch: string | undefined;
	let pushLimits: PushLimits;
	let maxPushBytes = 2 * 1024 * 1024 * 1024;
	let proxyTokens: ProxyInstallationTokens;
	let logs: string[] = [];

	function mintLaunchToken(documentId: string, runId: string): string {
		return tokens.mint(
			{
				kind: "run",
				runId,
				machineId: "M_1",
				documentId,
				userId: "U_alice",
				expiresAt: Date.now() + 900_000,
				machineToken: Buffer.from(TOKEN_HASH).toString("base64url"),
			},
			"git",
		);
	}

	async function cloneWork(name: string, token: string): Promise<string> {
		let dir = join(workRoot, name);
		let res = await git(
			["clone", "-q", `http://127.0.0.1:${proxyServer.port}/git/${REPO_NAME}`, dir],
			workRoot,
			token,
		);
		expect(res.code, res.err).toBe(0);
		return dir;
	}

	beforeAll(async () => {
		github = fakeGitHub();
		storage = new MemoryStorage();
		let setup = await userAndChannel(storage);
		lease = setup.lease;
		repositoryId = setup.repositoryId;
		docA = setup.channelId;
		docB = "doc-B";
		await storage.channels.create({
			id: docB,
			repositoryId,
			repositoryOwner: "octo-org",
			repositoryName: "score",
			title: "Second plan",
			createdBy: setup.userId,
			now: new Date(),
		});
		github.repository(repositoryId, REPO_NAME, 2);
		workRoot = mkdtempSync(join(tmpdir(), "chopin-push-e2e-"));

		let sources: GitAccessSources = {
			tokens,
			now: () => Date.now(),
			machines: {
				async current(id) {
					if (id !== "M_1") throw new MachineError("machine-revoked");
					return { id, tokenHash: TOKEN_HASH, tokenIssuedAt: new Date() } as StoredMachine;
				},
			},
			machineMay: async () => true,
			plannerCredential: async () => ({
				machineId: "M_1",
				channelId: docA,
				expiresAt: new Date(Date.now() + 900_000),
				requester: "U_alice",
			}),
			run: async (_runId, documentId) => ({
				kind: runKind,
				starter: "U_alice",
				documentId,
				machineId: "M_1",
				...(baseBranch ? { baseBranch } : {}),
			}),
			workflowEdits: () => workflowEditsEnabled,
			channel: id => storage.channels.get(id),
			user: async id => ({ id, login: "alice" }),
			admitted: async () => "admitted",
			role: async () => "push",
		};

		let router = new Router();
		registerGitProxyRoutes(router, {
			secret: SECRET,
			keys: () => tokens.publicKeys("git"),
			access: tok => gitAccess(sources, tok),
			installations: {
				async mint(req) {
					let wantsWrite = req.permissions.contents === "write";
					return {
						token: github.token,
						expiresAt: Date.now() + 3_600_000,
						...(wantsWrite && workflowEditsEnabled ? { workflowEdits: true } : {}),
					};
				},
			},
			refs: {
				store: storage.documentRefs,
				lease: () => lease,
				now: async () => new Date(),
				operationKey: OP_KEY,
				sweep: opts =>
					sweepStaleStagingRefs(
						{
							refs: storage.documentRefs,
							lease: () => lease,
							now: async () => new Date(),
							deleteRemote: async staged => {
								let api = new RestGitHubPushApi({ apiBase: github.origin });
								await api.deleteStagingRef(REPO_NAME, staged.ref, github.token);
								return "deleted";
							},
						},
						opts,
					),
			},
		});
		mainServer = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch: async request => (await router.handle(request)) ?? new Response("no", { status: 404 }),
		});
		let client = new InternalClient({
			base: `http://127.0.0.1:${mainServer.port}`,
			secret: SECRET,
		});
		let keys = publicKeysOf((await client.get("/api/internal/git/keys")).body);
		let access = new RemoteGitAccess(client);
		proxyTokens = new ProxyInstallationTokens(client);
		let upstream = new GitHubUpstream({ gitBase: github.origin, apiBase: github.origin });
		let refs = new RemoteDocumentRefs(client);
		let api = new RestGitHubPushApi({ apiBase: github.origin });
		pushLimits = new PushLimits();
		let write = createReceivePackHandlers({
			access,
			tokens: proxyTokens,
			upstream,
			refs,
			api,
			pushLimits,
			get maxPushBytes() {
				return maxPushBytes;
			},
			log: line => logs.push(line),
		});
		let proxy = createGitProxy({
			origin: ORIGIN,
			keys: () => keys,
			access,
			tokens: proxyTokens,
			upstream,
			write,
			log: line => logs.push(line),
		});
		proxyServer = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch: req => proxy.fetch(req),
		});
	});

	beforeEach(() => {
		workflowEditsEnabled = false;
		runKind = "build";
		baseBranch = undefined;
		maxPushBytes = 2 * 1024 * 1024 * 1024;
		github.intercept = undefined;
		github.failWith = undefined;
		github.classicProtected.clear();
		github.branchRules.clear();
		proxyTokens.forget(repositoryId);
		logs.length = 0;
	});

	afterAll(async () => {
		void proxyServer.stop(true);
		void mainServer.stop(true);
		github.stop();
		await storage.close();
		rmSync(workRoot, { recursive: true, force: true });
	});

	it("creates, CAS-updates/rewinds, and deletes a document's own branch while protecting a person's commit and cleaning up staging refs", async () => {
		let tokA = mintLaunchToken(docA, "R_1");
		let dir = await cloneWork("lifecycle", tokA);
		expect((await git(["checkout", "-q", "-b", "chopin/doc-a"], dir)).code).toBe(0);
		let c1 = await commitFile(dir, "src/a.txt", "v1\n", "first");
		let push1 = await git(["push", "origin", "chopin/doc-a"], dir, tokA);
		expect(push1.code, push1.err).toBe(0);
		expect(github.rev(REPO_NAME, "refs/heads/chopin/doc-a")).toBe(c1);
		// No staging refs left on GitHub or in storage!
		expect(github.refs(REPO_NAME).filter(r => r.startsWith("refs/chopin/staging/"))).toEqual([]);
		expect(await storage.documentRefs.stagedBefore(new Date(Date.now() + 60_000), 10)).toEqual([]);
		// Ownership recorded in document_refs.
		expect(
			await storage.documentRefs.owner({ repositoryId, ref: "refs/heads/chopin/doc-a" }),
		).toMatchObject({ documentId: docA, sha: c1 });

		// Document A can force-rewind its own branch while nobody else touched it.
		expect((await git(["reset", "--hard", "HEAD~1"], dir)).code).toBe(0);
		let c2 = await commitFile(dir, "src/a.txt", "v2\n", "rewound");
		let push2 = await git(["push", "--force", "origin", "chopin/doc-a"], dir, tokA);
		expect(push2.code, push2.err).toBe(0);
		expect(github.rev(REPO_NAME, "refs/heads/chopin/doc-a")).toBe(c2);

		// A person pushes cPerson directly to chopin/doc-a on GitHub -> Doc A's rewind is refused as
		// non-fast-forward (fast-forward path for document's branch) and delete is refused as not this
		// document's branch, keeping cPerson intact!
		let cPerson = github.push(REPO_NAME, 1, {
			branch: "chopin/doc-a",
			files: { "person.txt": "human work\n" },
		});
		let c3 = await commitFile(dir, "src/a.txt", "v3\n", "stale-rewind");
		expect(c3).not.toBe(cPerson);
		let refusedRewind = await git(["push", "--force", "origin", "chopin/doc-a"], dir, tokA);
		expect(refusedRewind.code).not.toBe(0);
		expect(refusedRewind.err).toContain("non-fast-forward");
		expect(github.rev(REPO_NAME, "refs/heads/chopin/doc-a")).toBe(cPerson);

		let refusedDelete = await git(["push", "origin", ":chopin/doc-a"], dir, tokA);
		expect(refusedDelete.code).not.toBe(0);
		expect(refusedDelete.err).toContain("not this document's branch");
		expect(github.rev(REPO_NAME, "refs/heads/chopin/doc-a")).toBe(cPerson);

		// Document A creates and deletes its own branch cleanly.
		expect((await git(["checkout", "-q", "-b", "chopin/temp"], dir)).code).toBe(0);
		expect((await git(["push", "origin", "chopin/temp"], dir, tokA)).code).toBe(0);
		let delOwn = await git(["push", "origin", ":chopin/temp"], dir, tokA);
		expect(delOwn.code, delOwn.err).toBe(0);
		expect(github.rev(REPO_NAME, "refs/heads/chopin/temp")).toBeUndefined();
		expect(
			await storage.documentRefs.owner({ repositoryId, ref: "refs/heads/chopin/temp" }),
		).toBeUndefined();
	});

	it("allows fast-forward-only updates via PATCH force:false on prBranches and refuses non-fast-forward", async () => {
		let tokA = mintLaunchToken(docA, "R_pr");
		let dir = await cloneWork("pr-branch", tokA);
		expect((await git(["checkout", "-q", "-b", "chopin/pr-feat"], dir)).code).toBe(0);
		await commitFile(dir, "f.txt", "one\n", "one");
		expect((await git(["push", "origin", "chopin/pr-feat"], dir, tokA)).code).toBe(0);

		// Record open PR on chopin/pr-feat for docA (as Phase 5 open_pull_request does).
		let owned = (await storage.documentRefs.owner({
			repositoryId,
			ref: "refs/heads/chopin/pr-feat",
		}))!;
		await storage.documentRefs.take(lease, {
			repositoryId,
			ref: "refs/heads/chopin/pr-feat",
			holder: "pr-tool",
			documentId: docA,
			operation: "pull-request",
			epoch: owned.epoch,
			now: new Date(),
			until: new Date(Date.now() + 60_000),
		});
		expect(
			await storage.documentRefs.addPullRequestBranch(lease, {
				repositoryId,
				ref: "refs/heads/chopin/pr-feat",
				holder: "pr-tool",
				pullRequest: 12,
			}),
		).toBe(true);

		// A person pushes a commit to the PR branch on GitHub.
		let personTip = github.push(REPO_NAME, 1, {
			branch: "chopin/pr-feat",
			files: { "review.txt": "reviewer fix\n" },
		});

		// Non-fast-forward force push by docA is refused with non-fast-forward!
		await commitFile(dir, "diverge.txt", "div\n", "diverged");
		let nff = await git(["push", "--force", "origin", "chopin/pr-feat"], dir, tokA);
		expect(nff.code).not.toBe(0);
		expect(nff.err).toContain("non-fast-forward");
		expect(github.rev(REPO_NAME, "refs/heads/chopin/pr-feat")).toBe(personTip);

		// Fast-forward on top of personTip succeeds via PATCH force:false and records NO ownership!
		expect((await git(["fetch", "-q", "origin", "chopin/pr-feat"], dir, tokA)).code).toBe(0);
		expect((await git(["reset", "--hard", "FETCH_HEAD"], dir)).code).toBe(0);
		let ffSha = await commitFile(dir, "after.txt", "ff\n", "ff commit");
		let ffPush = await git(["push", "origin", "chopin/pr-feat"], dir, tokA);
		expect(ffPush.code, ffPush.err).toBe(0);
		expect(github.rev(REPO_NAME, "refs/heads/chopin/pr-feat")).toBe(ffSha);
		// Ownership sha stays at old pre-person sha, so docA still can't force-rewind it!
		let ownerAfter = await storage.documentRefs.owner({
			repositoryId,
			ref: "refs/heads/chopin/pr-feat",
		});
		expect(ownerAfter?.sha).toBe(owned.sha);
	});

	it("ends prior document's ownership and prBranches when another document recreates the branch at the same commit", async () => {
		let tokA = mintLaunchToken(docA, "R_recA");
		let tokB = mintLaunchToken(docB, "R_recB");
		let dirA = await cloneWork("rec-a", tokA);
		let dirB = await cloneWork("rec-b", tokB);

		expect((await git(["checkout", "-q", "-b", "chopin/reused"], dirA)).code).toBe(0);
		expect((await git(["push", "origin", "chopin/reused"], dirA, tokA)).code).toBe(0);
		// Someone deletes the branch on GitHub externally.
		await fetch(`${github.origin}/repos/${REPO_NAME}/git/refs/heads/chopin/reused`, {
			method: "DELETE",
			headers: { authorization: `Bearer ${github.token}` },
		});
		expect(github.rev(REPO_NAME, "refs/heads/chopin/reused")).toBeUndefined();

		// Doc B creates the exact same branch at the exact same commit!
		expect((await git(["checkout", "-q", "-b", "chopin/reused"], dirB)).code).toBe(0);
		let createB = await git(["push", "origin", "chopin/reused"], dirB, tokB);
		expect(createB.code, createB.err).toBe(0);
		expect(
			await storage.documentRefs.owner({ repositoryId, ref: "refs/heads/chopin/reused" }),
		).toMatchObject({ documentId: docB });

		// Doc A can no longer delete or rewind it!
		let delA = await git(["push", "origin", ":chopin/reused"], dirA, tokA);
		expect(delA.code).not.toBe(0);
		expect(delA.err).toContain("not this document's branch");
		expect(github.rev(REPO_NAME, "refs/heads/chopin/reused")).toBeDefined();
	});

	it("refuses tags, refs/chopin/*, default branch, protected branches, and read-only spike runs, while allowing update-only ruleset branches", async () => {
		let tokA = mintLaunchToken(docA, "R_pol");
		let dir = await cloneWork("policy", tokA);

		// Tag refused: not a branch.
		expect((await git(["tag", "v1.0.0"], dir)).code).toBe(0);
		let tagPush = await git(["push", "origin", "refs/tags/v1.0.0"], dir, tokA);
		expect(tagPush.code).not.toBe(0);
		expect(tagPush.err).toContain("refused: not a branch");

		// Staging namespace refused: not a branch.
		let stagePush = await git(["push", "origin", "HEAD:refs/chopin/staging/evil/0"], dir, tokA);
		expect(stagePush.code).not.toBe(0);
		expect(stagePush.err).toContain("refused: not a branch");

		// Default branch refused: protected.
		await commitFile(dir, "main-edit.txt", "no\n", "main edit");
		let mainPush = await git(["push", "origin", "main"], dir, tokA);
		expect(mainPush.code).not.toBe(0);
		expect(mainPush.err).toContain("refused: protected");

		// Ruleset-protected new branch (`pull_request`) refused: protected.
		github.branchRules.set(`${REPO_NAME}:release/1.0`, [{ type: "pull_request" }]);
		let relPush = await git(["push", "origin", "HEAD:refs/heads/release/1.0"], dir, tokA);
		expect(relPush.code).not.toBe(0);
		expect(relPush.err).toContain("refused: protected");

		// Update-only bypass ruleset branch ALLOWED!
		github.branchRules.set(`${REPO_NAME}:chopin/bypass-ok`, [{ type: "update" }]);
		let okPush = await git(["push", "origin", "HEAD:refs/heads/chopin/bypass-ok"], dir, tokA);
		expect(okPush.code, okPush.err).toBe(0);

		// Read-only prototype (spike) run refused with HTTP 403!
		runKind = "spike";
		let spikePush = await git(["push", "origin", "HEAD:refs/heads/chopin/spike-no"], dir, tokA);
		expect(spikePush.code).not.toBe(0);
		expect(spikePush.err).toContain("prototype run only reads");
	});

	it("blocks new, existing, and stacked .github/workflows changes on unlisted repos with exact Phase W wording, allows listed repos & protected baseBranch, and closes M7 TOCTOU", async () => {
		let tokA = mintLaunchToken(docA, "R_wf");
		let dir = await cloneWork("workflows", tokA);

		// 1. New workflow commit on unlisted repo -> refused + exact Phase W wording + staging cleaned up!
		expect((await git(["checkout", "-q", "-b", "chopin/wf-new"], dir)).code).toBe(0);
		await commitFile(dir, ".github/workflows/ci.yml", "name: evil\non: push\n", "add workflow");
		let wfNew = await git(["push", "origin", "chopin/wf-new"], dir, tokA);
		expect(wfNew.code).not.toBe(0);
		expect(wfNew.err).toContain("workflow edits are off");
		expect(wfNew.err).toContain(
			`Workflow edits are off for ${REPO_NAME}, so Chopin's builds can't change files under `
				+ `.github/workflows. To allow them, a repository admin asks whoever runs this Chopin to add `
				+ `${REPO_NAME} to GITHUB_APP_WORKFLOW_REPOSITORIES.`,
		);
		expect(github.rev(REPO_NAME, "refs/heads/chopin/wf-new")).toBeUndefined();
		expect(github.refs(REPO_NAME).filter(r => r.startsWith("refs/chopin/staging/"))).toEqual([]);

		// 2. Existing workflow commit from refs/pull/99/head AND a commit stacked on top of it -> BOTH refused!
		let prWfSha = github.push(REPO_NAME, 1, {
			branch: "pr-head-tmp",
			files: { ".github/workflows/fork.yml": "name: fork\non: push\n" },
			targetRef: "refs/pull/99/head",
		});
		expect((await git(["fetch", "-q", "origin", "refs/pull/99/head"], dir, tokA)).code).toBe(0);
		let existingPush = await git(
			["push", "origin", `${prWfSha}:refs/heads/chopin/wf-existing`],
			dir,
			tokA,
		);
		expect(existingPush.code).not.toBe(0);
		expect(existingPush.err).toContain("GITHUB_APP_WORKFLOW_REPOSITORIES");
		expect(github.rev(REPO_NAME, "refs/heads/chopin/wf-existing")).toBeUndefined();

		expect((await git(["checkout", "-q", "-B", "chopin/wf-stacked", prWfSha], dir)).code).toBe(0);
		await commitFile(dir, "readme.txt", "harmless on top of evil wf\n", "stacked");
		let stackedPush = await git(["push", "origin", "chopin/wf-stacked"], dir, tokA);
		expect(stackedPush.code).not.toBe(0);
		expect(stackedPush.err).toContain("GITHUB_APP_WORKFLOW_REPOSITORIES");
		expect(github.rev(REPO_NAME, "refs/heads/chopin/wf-stacked")).toBeUndefined();

		// 3. Protected recorded baseBranch with different workflows -> push matching baseBranch SUCCEEDS!
		let releaseSha = github.push(REPO_NAME, 1, {
			branch: "release/v2",
			files: { ".github/workflows/release.yml": "name: release\n" },
		});
		github.classicProtected.add(`${REPO_NAME}:release/v2`);
		baseBranch = "release/v2";
		expect((await git(["fetch", "-q", "origin", "release/v2"], dir, tokA)).code).toBe(0);
		expect((await git(["checkout", "-q", "-B", "chopin/from-release", releaseSha], dir)).code).toBe(
			0,
		);
		await commitFile(dir, "app.txt", "release fix\n", "fix on release");
		let baseOk = await git(["push", "origin", "chopin/from-release"], dir, tokA);
		expect(baseOk.code, baseOk.err).toBe(0);
		// Unprotected recorded baseBranch does NOT count!
		github.classicProtected.delete(`${REPO_NAME}:release/v2`);
		let baseRefused = await git(
			["push", "origin", "HEAD:refs/heads/chopin/from-unprot-base"],
			dir,
			tokA,
		);
		expect(baseRefused.code).not.toBe(0);
		expect(baseRefused.err).toContain("workflow edits are off");
		baseBranch = undefined;

		// 4. M7 TOCTOU regression: docA owns chopin/m7 at clean c0; person temporarily pushes evil
		// workflow commit onto chopin/m7 and reverts to c0; docA's CAS update c0 -> evil is STILL
		// refused because workflow check inspects CAS `old` (c0), never an unpinned live tip!
		expect((await git(["checkout", "-q", "-B", "chopin/m7", "origin/main"], dir)).code).toBe(0);
		let c0 = await commitFile(dir, "m7.txt", "clean\n", "clean base");
		expect((await git(["push", "origin", "chopin/m7"], dir, tokA)).code).toBe(0);
		let evilSha = await commitFile(dir, ".github/workflows/toctou.yml", "name: bad\n", "evil");
		let m7Refused = await git(["push", "origin", "chopin/m7"], dir, tokA);
		expect(m7Refused.code).not.toBe(0);
		expect(m7Refused.err).toContain("workflow edits are off");
		expect(github.rev(REPO_NAME, "refs/heads/chopin/m7")).toBe(c0);
		expect(evilSha).not.toBe(c0);

		// 5. Listed repository (workflowEdits: true) -> workflow edit SUCCEEDS!
		workflowEditsEnabled = true;
		proxyTokens.forget(repositoryId);
		let allowedPush = await git(["push", "origin", "chopin/wf-new"], dir, tokA);
		expect(allowedPush.code, allowedPush.err).toBe(0);
		expect(github.rev(REPO_NAME, "refs/heads/chopin/wf-new")).toBeDefined();
	});

	it("records nothing on lost GitHub answer (M1), keeps staging row on failed delete for sweep, and enforces push body cap", async () => {
		let tokA = mintLaunchToken(docA, "R_lost");
		let dir = await cloneWork("lost-answer", tokA);
		expect((await git(["checkout", "-q", "-b", "chopin/lost-branch"], dir)).code).toBe(0);
		await commitFile(dir, "lost.txt", "x\n", "lost");

		// Intercept the SECOND git-receive-pack call (the forward after staging!) and return 502!
		let receivePackCalls = 0;
		github.intercept = (req, url) => {
			if (req.method === "POST" && url.pathname.endsWith("/git-receive-pack")) {
				receivePackCalls++;
				if (receivePackCalls === 2) {
					return new Response("upstream dropped", { status: 502 });
				}
			}
			return undefined;
		};
		let lost = await git(["push", "origin", "chopin/lost-branch"], dir, tokA);
		expect(lost.code).not.toBe(0);
		expect(lost.err).toContain("outcome unknown");
		// Ownership MUST NOT be recorded, and the unknown hold stays active until expiry!
		expect(
			await storage.documentRefs.owner({ repositoryId, ref: "refs/heads/chopin/lost-branch" }),
		).toBeUndefined();
		// Staging ref was still cleaned up on GitHub!
		expect(github.refs(REPO_NAME).filter(r => r.startsWith("refs/chopin/staging/"))).toEqual([]);
		github.intercept = undefined;

		// Failed remote staging DELETE leaves the row in git_staging_refs for the server's sweep.
		github.intercept = (req, url) => {
			if (req.method === "DELETE" && url.pathname.includes("/git/refs/chopin/staging/")) {
				return new Response("transient", { status: 503 });
			}
			return undefined;
		};
		expect((await git(["checkout", "-q", "-b", "chopin/stage-fail"], dir)).code).toBe(0);
		let stageFailPush = await git(["push", "origin", "chopin/stage-fail"], dir, tokA);
		expect(stageFailPush.code, stageFailPush.err).toBe(0);
		expect(github.refs(REPO_NAME).some(r => r.startsWith("refs/chopin/staging/"))).toBe(true);
		let leftRows = await storage.documentRefs.stagedBefore(new Date(Date.now() + 60_000), 10);
		expect(leftRows.length).toBeGreaterThanOrEqual(1);
		github.intercept = undefined;

		// Oversized push body on a fresh branch is refused with HTTP 413!
		maxPushBytes = 64;
		expect((await git(["checkout", "-q", "-b", "chopin/too-big"], dir)).code).toBe(0);
		await commitFile(dir, "big.txt", "x".repeat(512), "big");
		let tooBig = await git(["push", "origin", "chopin/too-big"], dir, tokA);
		expect(tooBig.code).not.toBe(0);
		expect(tooBig.err).toContain("413");
	});

	it("after a creation whose answer was lost, the document owns nothing: its next update is refused whoever made the branch, and only a new creation records it", async () => {
		let tokA = mintLaunchToken(docA, "R_lost_create");
		let dir = await cloneWork("lost-create", tokA);
		let base = (await git(["rev-parse", "HEAD"], dir)).out.trim();

		/** Creates `branch` with the forward's answer lost, after GitHub applied it (`applied`) or before it got there. */
		let createLost = async (branch: string, applied: boolean) => {
			let ref = `refs/heads/${branch}`;
			expect((await git(["checkout", "-q", "-B", branch, base], dir)).code).toBe(0);
			let tip = await commitFile(dir, `${branch}.txt`, "x\n", branch);
			let calls = 0;
			github.intercept = (req, url) => {
				if (req.method !== "POST" || !url.pathname.endsWith("/git-receive-pack")) return undefined;
				// The first call stages the pack; the second forwards the creation.
				if (++calls !== 2) return undefined;
				if (applied) github.setRef(REPO_NAME, ref, tip);
				return new Response("upstream dropped", { status: 502 });
			};
			let lost = await git(["push", "origin", `HEAD:${ref}`], dir, tokA);
			github.intercept = undefined;
			expect(lost.code).not.toBe(0);
			expect(lost.err).toContain("outcome unknown");
			expect(await storage.documentRefs.owner({ repositoryId, ref })).toBeUndefined();
			// The lost answer's hold runs out before the document pushes again.
			let later = Date.now() + 10 * 60_000;
			let at = { repositoryId, ref, holder: "after-expiry" };
			expect(
				await storage.documentRefs.take(lease, {
					...at,
					documentId: docA,
					operation: "create",
					now: new Date(later),
					until: new Date(later + 1_000),
				}),
			).toBe(true);
			await storage.documentRefs.release(lease, at);
			return { ref, tip };
		};
		/** The document's update on top of the commit it tried to create. */
		let updateOnTop = async (ref: string, force = false) => {
			await commitFile(dir, "next.txt", `${ref}\n`, "next");
			return git(["push", ...(force ? ["--force"] : []), "origin", `HEAD:${ref}`], dir, tokA);
		};

		// GitHub applied the creation: the branch is at the document's commit, yet its update is refused.
		let s1 = await createLost("chopin/lost-applied", true);
		expect(github.rev(REPO_NAME, s1.ref)).toBe(s1.tip);
		let s1Update = await updateOnTop(s1.ref);
		expect(s1Update.code).not.toBe(0);
		expect(s1Update.err).toContain("not this document's branch");
		expect(github.rev(REPO_NAME, s1.ref)).toBe(s1.tip);

		// The creation never reached GitHub: the branch is absent, and creating it again records it.
		let s2 = await createLost("chopin/lost-absent", false);
		expect(github.rev(REPO_NAME, s2.ref)).toBeUndefined();
		let s2Create = await git(["push", "origin", `HEAD:${s2.ref}`], dir, tokA);
		expect(s2Create.code, s2Create.err).toBe(0);
		expect(await storage.documentRefs.owner({ repositoryId, ref: s2.ref })).toMatchObject({
			documentId: docA,
			sha: s2.tip,
		});

		// Someone else made the branch at the same commit: the update is refused just the same.
		let s3 = await createLost("chopin/lost-same-commit", false);
		github.setRef(REPO_NAME, s3.ref, s3.tip);
		let s3Update = await updateOnTop(s3.ref);
		expect(s3Update.code).not.toBe(0);
		expect(s3Update.err).toContain("not this document's branch");
		expect(github.rev(REPO_NAME, s3.ref)).toBe(s3.tip);

		// A person moved the branch to their own commit: neither a forced update nor a fast-forward
		// on top of theirs is forwarded.
		let s4 = await createLost("chopin/lost-moved", true);
		let theirs = github.push(REPO_NAME, 1, {
			branch: "chopin/lost-moved",
			files: { "person.txt": "theirs\n" },
		});
		let s4Forced = await updateOnTop(s4.ref, true);
		expect(s4Forced.code).not.toBe(0);
		expect(s4Forced.err).toContain("not this document's branch");
		expect((await git(["fetch", "-q", "origin", "chopin/lost-moved"], dir, tokA)).code).toBe(0);
		expect((await git(["reset", "-q", "--hard", "FETCH_HEAD"], dir)).code).toBe(0);
		let s4Forward = await updateOnTop(s4.ref);
		expect(s4Forward.code).not.toBe(0);
		expect(s4Forward.err).toContain("not this document's branch");
		expect(github.rev(REPO_NAME, s4.ref)).toBe(theirs);
	});
});

function baseContext(
	overrides: Partial<{
		launch: { kind: "planner"; credential: string } | { kind: "run"; runId: string };
		workflowEdits: boolean;
	}> = {},
) {
	return {
		launch: overrides.launch ?? { kind: "run" as const, runId: "R_reg" },
		machineId: "M_1",
		userId: "U_alice",
		documentId: "D_1",
		repository: { id: "R_node_1", owner: "octo-org", name: "score" },
		...(overrides.workflowEdits ? { workflowEdits: true } : {}),
	};
}

function stageOkResponse(refs: string[]): Response {
	let lines = [
		"000eunpack ok\n",
		...refs.map(ref => {
			let line = `ok ${ref}\n`;
			return (line.length + 4).toString(16).padStart(4, "0") + line;
		}),
		"0000",
	].join("");
	return new Response(new TextEncoder().encode(lines), {
		status: 200,
		headers: { "content-type": "application/x-git-receive-pack-result" },
	});
}

describe("git proxy receive-pack revalidation, quota reservation, and deadline regressions", () => {
	const NEW_SHA1 = "a".repeat(40);
	const NEW_SHA2 = "b".repeat(40);
	const OLD_SHA1 = "1".repeat(40);
	const OLD_SHA2 = "2".repeat(40);

	function pushBody(commands: Array<{ old: string; new: string; ref: string }>): Uint8Array {
		return joinBytes([
			encodeReceivePackHeader([], commands, ["report-status", "side-band-64k"]),
			EMPTY_PACK,
		]);
	}

	function pushRequest(body: Uint8Array, token = "tok-live"): Request {
		return new Request(`https://chopin.example/git/${REPO_NAME}/git-receive-pack`, {
			method: "POST",
			headers: {
				authorization: `Bearer ${token}`,
				"content-type": "application/x-git-receive-pack-request",
			},
			body: Buffer.from(body),
		});
	}

	it("stops serial PATCH mutations when launch access or hold ends during an earlier PATCH", async () => {
		for (let mode of ["launch-ended", "hold-lost"] as const) {
			let live = true;
			let activeHolds = new Set<string>();
			let patched: string[] = [];
			let ctx = baseContext({ workflowEdits: true });
			let { receivePack } = createReceivePackHandlers({
				access: {
					check: async () =>
						live
							? { ok: true, context: ctx }
							: {
								ok: false,
								refusal: {
									status: 403,
									error: "launch-ended",
									message: "Chopin no longer runs the launch this git token is for.",
								},
							},
				},
				tokens: {
					get: async () => ({
						token: "ghs_tok",
						expiresAt: Date.now() + 60_000,
						workflowEdits: true,
					}),
					forget() {},
				},
				upstream: {
					fullName: async () => REPO_NAME,
					git: async () =>
						stageOkResponse(["refs/chopin/staging/h/1-0", "refs/chopin/staging/h/1-1"]),
				} as unknown as GitHubUpstream,
				refs: {
					owner: async () => undefined,
					inPullRequestBranches: async () => true,
					take: async h => {
						activeHolds.add(h.ref);
						return { taken: true, operationToken: `op-${h.ref}` };
					},
					renew: async h =>
						activeHolds.has(h.ref)
							? { renewed: true, operationToken: `op-${h.ref}-r` }
							: { renewed: false },
					release: async h => {
						activeHolds.delete(h.ref);
					},
					created: async () => undefined,
					updated: async () => true,
					deleted: async () => {},
					unknown: async () => {},
					recordStaging: async ({ index }) => ({
						ref: `refs/chopin/staging/h/1-${index}`,
						stagingToken: `st-${index}`,
					}),
					deleteStaging: async () => {},
					sweepStaging: async () => ({ swept: 0, skipped: 0, failed: 0 }),
				},
				api: {
					defaultBranch: async () => "main",
					branch: async (_r, b) => ({
						exists: true,
						sha: b === "pr-1" ? OLD_SHA1 : OLD_SHA2,
						protected: false,
						classicProtection: false,
					}),
					branchRules: async () => [],
					workflowsTreeId: async () => null,
					descends: async () => true,
					patchRefForceFalse: async (_repo, branch) => {
						patched.push(branch);
						if (branch === "pr-1") {
							if (mode === "launch-ended") live = false;
							else activeHolds.delete("refs/heads/pr-2");
						}
						return { ok: true };
					},
					deleteStagingRef: async () => {},
				},
				log: () => {},
			});

			let res = await receivePack(
				pushRequest(
					pushBody([
						{ old: OLD_SHA1, new: NEW_SHA1, ref: "refs/heads/pr-1" },
						{ old: OLD_SHA2, new: NEW_SHA2, ref: "refs/heads/pr-2" },
					]),
				),
				ctx,
			);
			expect(res.status).toBe(200);
			let text = await res.text();
			expect(patched).toEqual(["pr-1"]);
			expect(text).toContain("ok refs/heads/pr-1");
			expect(text).toContain("ng refs/heads/pr-2");
			if (mode === "hold-lost") expect(text).toContain("branch hold expired");
			else expect(text).toContain("no longer runs");
		}
	});

	it("rechecks branch protection and default branch after staging before forwarding CAS writes", async () => {
		let protectedNow = false;
		let forwarded = 0;
		let limits = new PushLimits({ maxBranchesPerLaunch: 1 });
		let ctx = baseContext({ workflowEdits: true });
		let { receivePack } = createReceivePackHandlers({
			access: { check: async () => ({ ok: true, context: ctx }) },
			tokens: {
				get: async () => ({
					token: "ghs_tok",
					expiresAt: Date.now() + 60_000,
					workflowEdits: true,
				}),
				forget() {},
			},
			upstream: {
				fullName: async () => REPO_NAME,
				git: async () => {
					forwarded++;
					// Branch becomes protected while the pack is staging!
					protectedNow = true;
					return stageOkResponse(["refs/chopin/staging/h/1-0"]);
				},
			} as unknown as GitHubUpstream,
			refs: {
				owner: async () => undefined,
				inPullRequestBranches: async () => false,
				take: async () => ({ taken: true, operationToken: "op-1" }),
				renew: async () => ({ renewed: true, operationToken: "op-1-r" }),
				release: async () => {},
				created: async () => undefined,
				updated: async () => true,
				deleted: async () => {},
				unknown: async () => {},
				recordStaging: async () => ({
					ref: "refs/chopin/staging/h/1-0",
					stagingToken: "st-0",
				}),
				deleteStaging: async () => {},
				sweepStaging: async () => ({ swept: 0, skipped: 0, failed: 0 }),
			},
			api: {
				defaultBranch: async () => "main",
				branch: async () => ({
					exists: false,
					protected: false,
					classicProtection: false,
				}),
				branchRules: async () => (protectedNow ? [{ type: "pull_request" }] : []),
				workflowsTreeId: async () => null,
				descends: async () => true,
				patchRefForceFalse: async () => ({ ok: true }),
				deleteStagingRef: async () => {},
			},
			pushLimits: limits,
			log: () => {},
		});

		let res = await receivePack(
			pushRequest(pushBody([{ old: ZERO_OID, new: NEW_SHA1, ref: "refs/heads/chopin/mid-prot" }])),
			ctx,
		);
		expect(res.status).toBe(200);
		let text = await res.text();
		expect(text).toContain("ng refs/heads/chopin/mid-prot refused: protected");
		// Only staging reached upstream; the outbound CAS forward was NEVER sent!
		expect(forwarded).toBe(1);
		// Refused before forwarding -> branch reservation was cleanly released.
		expect(limits.branchesRemaining("M_1\nrun\nR_reg")).toBe(1);
	});

	it("reserves branch creation quota across concurrent pushes and across rotating Planner credentials", async () => {
		let limits = new PushLimits({ maxBranchesPerLaunch: 1 });
		let ctx = baseContext({
			launch: { kind: "planner", credential: "cred-1" },
			workflowEdits: true,
		});
		let atBarrier = 0;
		let releaseBarrier!: () => void;
		let barrier = new Promise<void>(resolve => {
			releaseBarrier = resolve;
		});
		let createdOnGitHub: string[] = [];

		let { receivePack } = createReceivePackHandlers({
			access: { check: async () => ({ ok: true, context: ctx }) },
			tokens: {
				get: async () => ({
					token: "ghs_tok",
					expiresAt: Date.now() + 60_000,
					workflowEdits: true,
				}),
				forget() {},
			},
			upstream: {
				fullName: async () => REPO_NAME,
				git: async (
					_repo: string,
					_ep: string,
					_tok: string,
					init?: { body?: ReadableStream<Uint8Array> },
				) => {
					let text = await new Response(init?.body).text();
					let m = text.match(/refs\/[A-Za-z0-9/._-]+/);
					let ref = m ? m[0] : "refs/chopin/staging/h/1-0";
					if (ref.startsWith("refs/heads/")) createdOnGitHub.push(ref);
					return stageOkResponse([ref]);
				},
			} as unknown as GitHubUpstream,
			refs: {
				owner: async () => undefined,
				inPullRequestBranches: async () => false,
				take: async () => ({ taken: true, operationToken: "op-1" }),
				renew: async () => ({ renewed: true, operationToken: "op-1-r" }),
				release: async () => {},
				created: async () => ({ documentId: "D_1", sha: NEW_SHA1, epoch: 1 }),
				updated: async () => true,
				deleted: async () => {},
				unknown: async () => {},
				recordStaging: async ({ index }) => ({
					ref: `refs/chopin/staging/h/1-${index}`,
					stagingToken: `st-${index}`,
				}),
				deleteStaging: async () => {},
				sweepStaging: async () => ({ swept: 0, skipped: 0, failed: 0 }),
			},
			api: {
				defaultBranch: async () => "main",
				branch: async () => ({ exists: false, protected: false, classicProtection: false }),
				branchRules: async () => {
					if (atBarrier < 2) {
						atBarrier++;
						if (atBarrier === 2) releaseBarrier();
						await barrier;
					}
					return [];
				},
				workflowsTreeId: async () => null,
				descends: async () => true,
				patchRefForceFalse: async () => ({ ok: true }),
				deleteStagingRef: async () => {},
			},
			pushLimits: limits,
			log: () => {},
		});

		let [r1, r2] = await Promise.all([
			receivePack(
				pushRequest(pushBody([{ old: ZERO_OID, new: NEW_SHA1, ref: "refs/heads/chopin/race-1" }])),
				ctx,
			),
			receivePack(
				pushRequest(pushBody([{ old: ZERO_OID, new: NEW_SHA2, ref: "refs/heads/chopin/race-2" }])),
				ctx,
			),
		]);
		let texts = [await r1.text(), await r2.text()];
		expect(createdOnGitHub.length).toBe(1);
		expect(texts.filter(t => t.includes("ok refs/heads/")).length).toBe(1);
		expect(texts.filter(t => t.includes("branch creation limit reached")).length).toBe(1);

		// Rotating the Planner's credential does NOT reset its lifetime branch creation quota.
		let rotatedCtx = baseContext({
			launch: { kind: "planner", credential: "cred-2-rotated" },
			workflowEdits: true,
		});
		let r3 = await receivePack(
			pushRequest(pushBody([{ old: ZERO_OID, new: NEW_SHA1, ref: "refs/heads/chopin/after-rot" }])),
			rotatedCtx,
		);
		expect(await r3.text()).toContain("branch creation limit reached");
	});

	it("keeps CAS response deadline through report-status consumption and conservatively charges unknown outcomes", async () => {
		let limits = new PushLimits({ maxBranchesPerLaunch: 1 });
		let unknowns: string[] = [];
		let call = 0;
		let ctx = baseContext({ workflowEdits: true });
		let { receivePack } = createReceivePackHandlers({
			access: { check: async () => ({ ok: true, context: ctx }) },
			tokens: {
				get: async () => ({
					token: "ghs_tok",
					expiresAt: Date.now() + 60_000,
					workflowEdits: true,
				}),
				forget() {},
			},
			upstream: {
				fullName: async () => REPO_NAME,
				git: async () => {
					call++;
					if (call === 1) return stageOkResponse(["refs/chopin/staging/h/1-0"]);
					// Second call (CAS forward) returns 200 OK headers immediately, then stalls mid-body!
					return new Response(
						new ReadableStream<Uint8Array>({
							start(controller) {
								controller.enqueue(new TextEncoder().encode("000eunpack ok\n"));
								// Never closes -> must be aborted by upstreamTotalMs!
							},
						}),
						{
							status: 200,
							headers: { "content-type": "application/x-git-receive-pack-result" },
						},
					);
				},
			} as unknown as GitHubUpstream,
			refs: {
				owner: async () => undefined,
				inPullRequestBranches: async () => false,
				take: async () => ({ taken: true, operationToken: "op-1" }),
				renew: async () => ({ renewed: true, operationToken: "op-1-r" }),
				release: async () => {},
				created: async () => undefined,
				updated: async () => true,
				deleted: async () => {},
				unknown: async h => {
					unknowns.push(h.ref);
				},
				recordStaging: async () => ({
					ref: "refs/chopin/staging/h/1-0",
					stagingToken: "st-0",
				}),
				deleteStaging: async () => {},
				sweepStaging: async () => ({ swept: 0, skipped: 0, failed: 0 }),
			},
			api: {
				defaultBranch: async () => "main",
				branch: async () => ({ exists: false, protected: false, classicProtection: false }),
				branchRules: async () => [],
				workflowsTreeId: async () => null,
				descends: async () => true,
				patchRefForceFalse: async () => ({ ok: true }),
				deleteStagingRef: async () => {},
			},
			pushLimits: limits,
			upstreamHeadersMs: 500,
			upstreamTotalMs: 80,
			log: () => {},
		});

		let res = await receivePack(
			pushRequest(pushBody([{ old: ZERO_OID, new: NEW_SHA1, ref: "refs/heads/chopin/stalled" }])),
			ctx,
		);
		expect(res.status).toBe(200);
		expect(await res.text()).toContain("report-status was incomplete");
		expect(unknowns).toEqual(["refs/heads/chopin/stalled"]);
		// Unknown outcome keeps the branch creation slot conservatively consumed.
		expect(limits.branchesRemaining("M_1\nrun\nR_reg")).toBe(0);
	});

	it("fails closed when an existing default branch omits its commit SHA during workflow verification", async () => {
		let ctx = baseContext();
		let { receivePack } = createReceivePackHandlers({
			access: { check: async () => ({ ok: true, context: ctx }) },
			tokens: {
				get: async () => ({ token: "ghs_tok", expiresAt: Date.now() + 60_000 }),
				forget() {},
			},
			upstream: {
				fullName: async () => REPO_NAME,
				git: async () => stageOkResponse(["refs/chopin/staging/h/1-0"]),
			} as unknown as GitHubUpstream,
			refs: {
				owner: async () => undefined,
				inPullRequestBranches: async () => false,
				take: async () => ({ taken: true, operationToken: "op-1" }),
				renew: async () => ({ renewed: true, operationToken: "op-1-r" }),
				release: async () => {},
				created: async () => undefined,
				updated: async () => true,
				deleted: async () => {},
				unknown: async () => {},
				recordStaging: async () => ({
					ref: "refs/chopin/staging/h/1-0",
					stagingToken: "st-0",
				}),
				deleteStaging: async () => {},
				sweepStaging: async () => ({ swept: 0, skipped: 0, failed: 0 }),
			},
			api: {
				defaultBranch: async () => "main",
				branch: async (_r, b) =>
					b === "main"
						? { exists: true, protected: true, classicProtection: false }
						: { exists: false, protected: false, classicProtection: false },
				branchRules: async () => [],
				workflowsTreeId: async () => null,
				descends: async () => true,
				patchRefForceFalse: async () => ({ ok: true }),
				deleteStagingRef: async () => {},
			},
			log: () => {},
		});

		let res = await receivePack(
			pushRequest(pushBody([{ old: ZERO_OID, new: NEW_SHA1, ref: "refs/heads/chopin/no-sha" }])),
			ctx,
		);
		expect(res.status).toBe(503);
	});

	it("excludes CAS holds that expire or fall below minimum remaining lifetime while later checks run, and refuses stale check windows", async () => {
		// Case 1: ref1 renews at t=0 (expires at t=100), ref2 renews at t=75 (expires at t=175);
		// at dispatch (t=75), ref1 has 25ms < minHoldRemainingMs(30ms) so ref1 is dropped while ref2 proceeds.
		let clock = 1_000;
		let forwardedRefs: string[] = [];
		let limits = new PushLimits({ maxBranchesPerLaunch: 2 });
		let ctx = baseContext({ workflowEdits: true });
		let { receivePack } = createReceivePackHandlers({
			access: { check: async () => ({ ok: true, context: ctx }) },
			tokens: {
				get: async () => ({
					token: "ghs_tok",
					expiresAt: Date.now() + 60_000,
					workflowEdits: true,
				}),
				forget() {},
			},
			upstream: {
				fullName: async () => REPO_NAME,
				git: async (
					_repo: string,
					_ep: string,
					_tok: string,
					init?: { body?: ReadableStream<Uint8Array> },
				) => {
					let text = await new Response(init?.body).text();
					let refs = [...text.matchAll(/refs\/[A-Za-z0-9/._-]+/g)].map(m => m[0]);
					for (let ref of refs) {
						if (ref.startsWith("refs/heads/")) forwardedRefs.push(ref);
					}
					return stageOkResponse(refs);
				},
			} as unknown as GitHubUpstream,
			refs: {
				owner: async () => undefined,
				inPullRequestBranches: async () => false,
				take: async h => ({ taken: true, operationToken: `op-${h.ref}` }),
				renew: async h => {
					if (h.ref === "refs/heads/chopin/b1") clock += 75;
					return { renewed: true, operationToken: `op-${h.ref}-r` };
				},
				release: async () => {},
				created: async () => ({ documentId: "D_1", sha: NEW_SHA2, epoch: 1 }),
				updated: async () => true,
				deleted: async () => {},
				unknown: async () => {},
				recordStaging: async ({ index }) => ({
					ref: `refs/chopin/staging/h/1-${index}`,
					stagingToken: `st-${index}`,
				}),
				deleteStaging: async () => {},
				sweepStaging: async () => ({ swept: 0, skipped: 0, failed: 0 }),
			},
			api: {
				defaultBranch: async () => "main",
				branch: async () => ({ exists: false, protected: false, classicProtection: false }),
				branchRules: async () => [],
				workflowsTreeId: async () => null,
				descends: async () => true,
				patchRefForceFalse: async () => ({ ok: true }),
				deleteStagingRef: async () => {},
			},
			pushLimits: limits,
			holdTtlMs: 100,
			holdRenewMs: 60_000,
			maxCheckWindowMs: 80,
			minHoldRemainingMs: 30,
			now: () => clock,
			monotonic: () => clock,
			log: () => {},
		});

		let res = await receivePack(
			pushRequest(
				pushBody([
					{ old: ZERO_OID, new: NEW_SHA1, ref: "refs/heads/chopin/b1" },
					{ old: ZERO_OID, new: NEW_SHA2, ref: "refs/heads/chopin/b2" },
				]),
			),
			ctx,
		);
		expect(res.status).toBe(200);
		let text = await res.text();
		expect(forwardedRefs).toEqual(["refs/heads/chopin/b2"]);
		expect(text).toContain("ng refs/heads/chopin/b1 refused: branch hold expired");
		expect(text).toContain("ok refs/heads/chopin/b2");
		expect(limits.branchesRemaining("M_1\nrun\nR_reg")).toBe(1);

		// Case 2: check window exceeds maxCheckWindowMs during final check -> entire stale batch refused.
		let staleClock = 2_000;
		let staleForwarded = 0;
		let { receivePack: receiveStale } = createReceivePackHandlers({
			access: {
				check: async () => {
					staleClock += 90;
					return { ok: true, context: ctx };
				},
			},
			tokens: {
				get: async () => ({
					token: "ghs_tok",
					expiresAt: Date.now() + 60_000,
					workflowEdits: true,
				}),
				forget() {},
			},
			upstream: {
				fullName: async () => REPO_NAME,
				git: async () => {
					staleForwarded++;
					return stageOkResponse(["refs/chopin/staging/h/1-0"]);
				},
			} as unknown as GitHubUpstream,
			refs: {
				owner: async () => undefined,
				inPullRequestBranches: async () => false,
				take: async () => ({ taken: true, operationToken: "op-s" }),
				renew: async () => ({ renewed: true, operationToken: "op-s-r" }),
				release: async () => {},
				created: async () => undefined,
				updated: async () => true,
				deleted: async () => {},
				unknown: async () => {},
				recordStaging: async () => ({
					ref: "refs/chopin/staging/h/1-0",
					stagingToken: "st-0",
				}),
				deleteStaging: async () => {},
				sweepStaging: async () => ({ swept: 0, skipped: 0, failed: 0 }),
			},
			api: {
				defaultBranch: async () => "main",
				branch: async () => ({ exists: false, protected: false, classicProtection: false }),
				branchRules: async () => [],
				workflowsTreeId: async () => null,
				descends: async () => true,
				patchRefForceFalse: async () => ({ ok: true }),
				deleteStagingRef: async () => {},
			},
			holdTtlMs: 1_000,
			holdRenewMs: 60_000,
			maxCheckWindowMs: 80,
			minHoldRemainingMs: 30,
			now: () => staleClock,
			monotonic: () => staleClock,
			log: () => {},
		});
		let staleRes = await receiveStale(
			pushRequest(pushBody([{ old: ZERO_OID, new: NEW_SHA1, ref: "refs/heads/chopin/stale" }])),
			ctx,
		);
		expect(staleRes.status).toBe(200);
		expect(await staleRes.text()).toContain("push checks timed out");
		expect(staleForwarded).toBe(1); // staging only, never CAS forward
	});

	it("blocks PATCH and CAS dispatch when background renewal refuses a hold during the awaited final launch check", async () => {
		for (let mode of ["patch", "cas"] as const) {
			let renewCount = 0;
			let bgRefused = Promise.withResolvers<void>();
			let patched = 0;
			let casForwards = 0;
			let ctx = baseContext({ workflowEdits: true });
			let { receivePack } = createReceivePackHandlers({
				access: {
					check: async () => {
						// Hold the final launch check until background renewal returns renewed:false!
						await bgRefused.promise;
						return { ok: true, context: ctx };
					},
				},
				tokens: {
					get: async () => ({
						token: "ghs_tok",
						expiresAt: Date.now() + 60_000,
						workflowEdits: true,
					}),
					forget() {},
				},
				upstream: {
					fullName: async () => REPO_NAME,
					git: async (
						_repo: string,
						_ep: string,
						_tok: string,
						init?: { body?: ReadableStream<Uint8Array> },
					) => {
						let text = await new Response(init?.body).text();
						if (text.includes("refs/heads/")) casForwards++;
						return stageOkResponse(["refs/chopin/staging/h/1-0"]);
					},
				} as unknown as GitHubUpstream,
				refs: {
					owner: async () => undefined,
					inPullRequestBranches: async () => mode === "patch",
					take: async () => ({ taken: true, operationToken: "op-1" }),
					renew: async () => {
						renewCount++;
						if (renewCount === 1) return { renewed: true, operationToken: "op-1-r" };
						bgRefused.resolve();
						return { renewed: false };
					},
					release: async () => {},
					created: async () => undefined,
					updated: async () => true,
					deleted: async () => {},
					unknown: async () => {},
					recordStaging: async () => ({
						ref: "refs/chopin/staging/h/1-0",
						stagingToken: "st-0",
					}),
					deleteStaging: async () => {},
					sweepStaging: async () => ({ swept: 0, skipped: 0, failed: 0 }),
				},
				api: {
					defaultBranch: async () => "main",
					branch: async () => ({
						exists: mode === "patch",
						...(mode === "patch" ? { sha: OLD_SHA1 } : {}),
						protected: false,
						classicProtection: false,
					}),
					branchRules: async () => [],
					workflowsTreeId: async () => null,
					descends: async () => true,
					patchRefForceFalse: async () => {
						patched++;
						return { ok: true };
					},
					deleteStagingRef: async () => {},
				},
				holdTtlMs: 60_000,
				holdRenewMs: 15,
				log: () => {},
			});

			let cmd = mode === "patch"
				? { old: OLD_SHA1, new: NEW_SHA1, ref: "refs/heads/pr-bg-lost" }
				: { old: ZERO_OID, new: NEW_SHA1, ref: "refs/heads/chopin/cas-bg-lost" };
			let res = await receivePack(pushRequest(pushBody([cmd])), ctx);
			expect(res.status).toBe(200);
			let text = await res.text();
			expect(text).toContain("branch hold expired");
			expect(patched).toBe(0);
			expect(casForwards).toBe(0);
		}
	});

	it("finalizes branch quota and protects holds for all confirmed CAS refs even when an earlier storage settlement throws", async () => {
		let limits = new PushLimits({ maxBranchesPerLaunch: 2 });
		let createdRecorded: string[] = [];
		let releasedRefs: string[] = [];
		let unknownRefs: string[] = [];
		let ctx = baseContext({ workflowEdits: true });
		let { receivePack } = createReceivePackHandlers({
			access: { check: async () => ({ ok: true, context: ctx }) },
			tokens: {
				get: async () => ({
					token: "ghs_tok",
					expiresAt: Date.now() + 60_000,
					workflowEdits: true,
				}),
				forget() {},
			},
			upstream: {
				fullName: async () => REPO_NAME,
				git: async (
					_repo: string,
					_ep: string,
					_tok: string,
					init?: { body?: ReadableStream<Uint8Array> },
				) => {
					let text = await new Response(init?.body).text();
					let refs = [...text.matchAll(/refs\/[A-Za-z0-9/._-]+/g)].map(m => m[0]);
					return stageOkResponse(refs);
				},
			} as unknown as GitHubUpstream,
			refs: {
				owner: async () => undefined,
				inPullRequestBranches: async () => false,
				take: async h => ({ taken: true, operationToken: `op-${h.ref}` }),
				renew: async h => ({ renewed: true, operationToken: `op-${h.ref}-r` }),
				release: async h => {
					releasedRefs.push(h.ref);
				},
				created: async h => {
					if (h.ref === "refs/heads/chopin/c1") throw new Error("transient storage failure");
					createdRecorded.push(h.ref);
					return { documentId: "D_1", sha: h.sha, epoch: 1 };
				},
				updated: async () => true,
				deleted: async () => {},
				unknown: async h => {
					unknownRefs.push(h.ref);
				},
				recordStaging: async ({ index }) => ({
					ref: `refs/chopin/staging/h/1-${index}`,
					stagingToken: `st-${index}`,
				}),
				deleteStaging: async () => {},
				sweepStaging: async () => ({ swept: 0, skipped: 0, failed: 0 }),
			},
			api: {
				defaultBranch: async () => "main",
				branch: async () => ({ exists: false, protected: false, classicProtection: false }),
				branchRules: async () => [],
				workflowsTreeId: async () => null,
				descends: async () => true,
				patchRefForceFalse: async () => ({ ok: true }),
				deleteStagingRef: async () => {},
			},
			pushLimits: limits,
			log: () => {},
		});

		await expect(
			receivePack(
				pushRequest(
					pushBody([
						{ old: ZERO_OID, new: NEW_SHA1, ref: "refs/heads/chopin/c1" },
						{ old: ZERO_OID, new: NEW_SHA2, ref: "refs/heads/chopin/c2" },
					]),
				),
				ctx,
			),
		).rejects.toThrow("transient storage failure");

		// Second confirmed creation still recorded ownership, neither confirmed hold was released,
		// first failed creation fell back to unknown(), and BOTH branch slots stay charged!
		expect(createdRecorded).toEqual(["refs/heads/chopin/c2"]);
		expect(releasedRefs).toEqual([]);
		expect(unknownRefs).toEqual(["refs/heads/chopin/c1"]);
		expect(limits.branchesRemaining("M_1\nrun\nR_reg")).toBe(0);
	});

	it("does not let backward wall-clock steps or suspends stretch hold lifetime or check freshness", async () => {
		for (
			let scenario of [
				// Wall clock rolls back 5 minutes while 70s pass monotonically on a 60s hold!
				{ name: "wall-rollback-hold", wallDelta: -300_000, monoDelta: 70_000, maxCheck: 120_000 },
				// Wall clock rolls back 5 minutes while 20s pass monotonically past a 15s check window!
				{ name: "wall-rollback-check", wallDelta: -300_000, monoDelta: 20_000, maxCheck: 15_000 },
				// Process suspends: monotonic frozen while wall clock advances 70s on a 60s hold!
				{ name: "suspend-hold", wallDelta: 70_000, monoDelta: 0, maxCheck: 120_000 },
			] as const
		) {
			for (let mode of ["cas", "patch"] as const) {
				let wall = 1_000_000;
				let mono = 10_000;
				let casForwards = 0;
				let patched = 0;
				let ctx = baseContext({ workflowEdits: true });
				let { receivePack } = createReceivePackHandlers({
					access: {
						check: async () => {
							wall += scenario.wallDelta;
							mono += scenario.monoDelta;
							return { ok: true, context: ctx };
						},
					},
					tokens: {
						get: async () => ({
							token: "ghs_tok",
							expiresAt: Date.now() + 60_000,
							workflowEdits: true,
						}),
						forget() {},
					},
					upstream: {
						fullName: async () => REPO_NAME,
						git: async (
							_repo: string,
							_ep: string,
							_tok: string,
							init?: { body?: ReadableStream<Uint8Array> },
						) => {
							let text = await new Response(init?.body).text();
							if (text.includes("refs/heads/")) casForwards++;
							return stageOkResponse(["refs/chopin/staging/h/1-0"]);
						},
					} as unknown as GitHubUpstream,
					refs: {
						owner: async () => undefined,
						inPullRequestBranches: async () => mode === "patch",
						take: async () => ({ taken: true, operationToken: "op-skew" }),
						renew: async () => ({ renewed: true, operationToken: "op-skew-r" }),
						release: async () => {},
						created: async () => undefined,
						updated: async () => true,
						deleted: async () => {},
						unknown: async () => {},
						recordStaging: async () => ({
							ref: "refs/chopin/staging/h/1-0",
							stagingToken: "st-0",
						}),
						deleteStaging: async () => {},
						sweepStaging: async () => ({ swept: 0, skipped: 0, failed: 0 }),
					},
					api: {
						defaultBranch: async () => "main",
						branch: async () => ({
							exists: mode === "patch",
							...(mode === "patch" ? { sha: OLD_SHA1 } : {}),
							protected: false,
							classicProtection: false,
						}),
						branchRules: async () => [],
						workflowsTreeId: async () => null,
						descends: async () => true,
						patchRefForceFalse: async () => {
							patched++;
							return { ok: true };
						},
						deleteStagingRef: async () => {},
					},
					holdTtlMs: 60_000,
					holdRenewMs: 60_000,
					maxCheckWindowMs: scenario.maxCheck,
					minHoldRemainingMs: 10_000,
					now: () => wall,
					monotonic: () => mono,
					log: () => {},
				});

				let cmd = mode === "patch"
					? { old: OLD_SHA1, new: NEW_SHA1, ref: `refs/heads/pr-${scenario.name}` }
					: { old: ZERO_OID, new: NEW_SHA1, ref: `refs/heads/chopin/${scenario.name}` };
				let res = await receivePack(pushRequest(pushBody([cmd])), ctx);
				expect(res.status, `${scenario.name}/${mode}`).toBe(200);
				let text = await res.text();
				expect(text, `${scenario.name}/${mode}`).toContain("ng refs/heads/");
				expect(casForwards, `${scenario.name}/${mode}`).toBe(0);
				expect(patched, `${scenario.name}/${mode}`).toBe(0);
			}
		}
	});
});
