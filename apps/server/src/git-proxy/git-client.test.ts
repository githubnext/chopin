import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type Harness, harness } from "./harness.test-fixtures";

/** Real git clients fetch through the proxy, against `git http-backend` standing in for GitHub. */

let h: Harness;
let work: string;
let head: string;

beforeAll(async () => {
	h = harness();
	let bare = h.github.repository("R_kgDOscore", "octo-org/score", 40, 256);
	head = (await git(["rev-parse", "main"], bare)).trim();
	work = mkdtempSync(join(tmpdir(), "chopin-git-client-"));
});

afterAll(() => {
	h.stop();
	rmSync(work, { recursive: true, force: true });
});

/** Runs git without blocking, since the proxy answers it from this same process. */
async function git(args: string[], cwd: string): Promise<string> {
	let child = Bun.spawn(["git", ...args], {
		cwd,
		env: {
			PATH: process.env.PATH ?? "",
			HOME: cwd,
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_TERMINAL_PROMPT: "0",
		},
		stderr: "pipe",
		stdout: "pipe",
	});
	let [out, err, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	if (code !== 0) throw new Error(`git ${args[args.length - 2]} ${args[args.length - 1]}: ${err}`);
	return out;
}

function authorized(...args: string[]): string[] {
	return ["-c", `http.extraHeader=Authorization: Bearer ${h.token()}`, ...args];
}

async function clone(name: string, url: string, extra: string[] = []): Promise<string> {
	let into = join(work, name);
	await git(authorized(...extra, "clone", "-q", url, into), work);
	return into;
}

for (let version of ["2", "1", "0"]) {
	test(`git clones over protocol version ${version}`, async () => {
		let into = await clone(`v${version}`, h.url("octo-org/score"), [
			"-c",
			`protocol.version=${version}`,
		]);
		expect((await git(["rev-parse", "HEAD"], into)).trim()).toBe(head);
		let posts = h.github.seen.filter(seen => seen.path.endsWith("/git-upload-pack"));
		expect(posts.length).toBeGreaterThan(0);
		let advert = h.github.seen.findLast(seen => seen.path.includes("info/refs"))!;
		if (version === "2") expect(advert.headers["git-protocol"]).toBe("version=2");
		else expect(advert.headers["git-protocol"] ?? "version=1").not.toBe("version=2");
	});
}

test("the suffixes nothing, .git and / all reach the repository", async () => {
	for (let [name, suffix] of [["plain", ""], ["dotgit", ".git"], ["slash", "/"]] as const) {
		let into = await clone(`suffix-${name}`, h.url("octo-org/score", suffix));
		expect((await git(["rev-parse", "HEAD"], into)).trim()).toBe(head);
	}
});

test("a blobless partial clone fetches the blobs it checks out later", async () => {
	let partial = join(work, "partial-blobless");
	await git(
		authorized(
			"clone",
			"-q",
			"--filter=blob:none",
			"--no-checkout",
			h.url("octo-org/score"),
			partial,
		),
		work,
	);
	await git(authorized("checkout", "-q", "main"), partial);
	expect((await git(["rev-parse", "HEAD"], partial)).trim()).toBe(head);
	expect(await git(["config", "remote.origin.promisor"], partial)).toBe("true\n");
});

test("a fetch with many haves, which git sends gzipped, comes through", async () => {
	let into = await clone("incremental", h.url("octo-org/score"), ["-c", "protocol.version=0"]);
	// Commits of its own give the fetch's negotiation more than a kilobyte of haves to send.
	for (let n = 0; n < 40; n++) {
		await git(
			[
				"-c",
				"user.name=t",
				"-c",
				"user.email=t@example.com",
				"-c",
				"commit.gpgsign=false",
				"commit",
				"-q",
				"--allow-empty",
				"-m",
				`local ${n}`,
			],
			into,
		);
	}
	await h.github.push("octo-org/score", 2);
	let posts = () => h.github.seen.filter(seen => seen.path.endsWith("/git-upload-pack")).length;
	let before = posts();
	await git(authorized("-c", "protocol.version=0", "fetch", "-q", "origin"), into);
	expect(posts()).toBeGreaterThan(before);
	expect((await git(["rev-parse", "origin/main"], into)).trim()).not.toBe(head);
	expect(h.gzipped).toBeGreaterThan(0);
});

test("GitHub never sees the client's git token, only the installation token", () => {
	let installation = `Basic ${Buffer.from(`x-access-token:${h.github.token}`).toString("base64")}`;
	let git = h.github.seen.filter(seen => seen.path !== "/graphql");
	expect(git.length).toBeGreaterThan(0);
	for (let seen of h.github.seen) {
		expect(JSON.stringify(seen.headers)).not.toContain("chopin_git_");
		expect(seen.headers.cookie).toBeUndefined();
	}
	for (let seen of git) expect(seen.headers.authorization).toBe(installation);
	expect(h.logs.some(line => line.includes("chopin_git_"))).toBe(false);
});

test("each fetch is audited with IDs only", () => {
	let fetches = h.logs.filter(line => line.startsWith("chopin: git fetch for planner on machine "));
	expect(fetches.length).toBeGreaterThan(0);
	expect(fetches[0]).toMatch(
		/^chopin: git fetch for planner on machine machine-1 in octo-org\/score \(repository R_kgDOscore\), document doc-1, for user user-1: sent, [0-9]+ bytes$/,
	);
});
