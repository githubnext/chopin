import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	githubEnvironment,
	GitHubRefused,
	githubToken,
	githubToolsEnvironment,
	gitRelayCredentials,
	inheritsGitHub,
	revokeGitHubToken,
	withoutGitHub,
} from "./github-token";
import { githubExpired, githubRefusal, githubWithdrawn } from "./told-chopin";
import { BOT, STARTER } from "./testing/github-grant";
import { ended } from "./testing/ended";
import { busyRemoving } from "./testing/busy-files";
import { redirectedRevocation, withGitHubApi } from "./testing/github-api";
import { removals } from "./testing/removals";

const MACHINE = `chopin_m_${"M".repeat(43)}`;

/**
 * A Chopin whose github-token route answers each request with the next of `answers` (the last
 * repeats) and records what it was asked.
 */
function chopin(answers: Array<() => Response | Promise<Response>>) {
	let asked: unknown[] = [];
	let server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			if (new URL(request.url).pathname !== "/api/connector/github-token") {
				return new Response(null, { status: 404 });
			}
			expect(request.headers.get("authorization")).toBe(`Bearer ${MACHINE}`);
			asked.push(await request.json());
			let answer = answers[Math.min(asked.length - 1, answers.length - 1)]!;
			return answer();
		},
	});
	return { url: `http://127.0.0.1:${server.port}`, asked, stop: () => server.stop(true) };
}

let issued = (token: string, expiresAt = Date.now() + 3_600_000) => () =>
	Response.json({
		token,
		expiresAt,
		kind: "installation",
		permissions: { contents: "write", pull_requests: "write", metadata: "read" },
		identity: BOT,
		starter: STARTER,
	});

/** git with only `global` as the person's configuration, under `env`. */
function git(cwd: string, global: string, env: Record<string, string>, ...args: string[]) {
	return spawnSync("git", args, {
		cwd,
		encoding: "utf8",
		input: args[0] === "credential" ? "protocol=https\nhost=github.com\n\n" : undefined,
		env: {
			PATH: process.env.PATH,
			HOME: global.replace(/\/[^/]+$/, ""),
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_CONFIG_GLOBAL: global,
			...env,
		},
	});
}

// gh and git each start as a process of their own, and a CI shard runs four test files at once on
// four CPUs, so starting them can take seconds there: more than bun's 5-second default leaves. The
// renewal gets 10 seconds and gh 10, so either failing says why well inside the test's 30.
test(
	"a launch's token is asked for with what it is for, and gh and git read it, renewed, from the launch's own files",
	async () => {
		let first = `ghs_${"A".repeat(36)}`;
		let second = `ghs_${"B".repeat(36)}`;
		let server = chopin([issued(first, Date.now() + 1000), issued(second)]);
		let folder = await mkdtemp(join(tmpdir(), "chopin-github-token-"));
		try {
			let github = await githubToken({
				url: server.url,
				machine: MACHINE,
				repository: "org/repo",
				purpose: "run",
				run: "run-1",
				document: "doc-1",
				folder,
				// Due at once: the first token is replaced as soon as it is written.
				renewBeforeMs: 60_000,
			});
			expect(server.asked[0]).toEqual({
				repository: "org/repo",
				purpose: "run",
				run: "run-1",
				document: "doc-1",
			});
			expect(github.identity).toEqual(BOT);
			expect(github.starter).toEqual(STARTER);
			let renewal = Date.now() + 10_000;
			let renewed = async () =>
				server.asked.length >= 2 && (await readFile(github.file, "utf8")).includes(second);
			while (!await renewed() && Date.now() < renewal) await Bun.sleep(10);
			expect(await readFile(github.file, "utf8")).toBe(`${second}\n`);
			expect((await Bun.file(github.file).stat()).mode & 0o777).toBe(0o600);
			let env = githubEnvironment(github, "org/repo");
			// gh itself, as an agent runs it, finds the renewed token in the launch's configuration.
			if (Bun.which("gh")) {
				let gh = spawnSync("gh", ["auth", "token", "--hostname", "github.com"], {
					encoding: "utf8",
					env: { PATH: process.env.PATH, HOME: folder, ...env },
					timeout: 10_000,
				});
				expect({ status: gh.status, error: gh.error?.message, stderr: gh.stderr })
					.toMatchObject({ status: 0 });
				expect(gh.stdout.trim()).toBe(second);
			}
			// git is shown it for github.com, whatever helper the person's configuration names.
			let global = join(folder, "gitconfig");
			await writeFile(global, `[credential]\n\thelper = "!echo password=theirs; :"\n`);
			let filled = git(folder, global, env, "credential", "fill");
			expect(filled.stdout).toContain(`password=${second}\n`);
			expect(filled.stdout).not.toContain("theirs");
			expect(github.secrets()).toEqual([first, second]);
			await github.stop();
			expect(existsSync(github.file)).toBe(false);
			expect(existsSync(github.config)).toBe(false);
		} finally {
			server.stop();
			await rm(folder, { recursive: true, force: true });
		}
	},
	30_000,
);

test("every refusal stops the launch before anything starts, naming the repository and never the machine's own login", async () => {
	for (
		let code of [
			"repository-forbidden",
			"app-cannot-push",
			"starter-cannot-push",
			"run-unknown",
			"no-grant",
		]
	) {
		let server = chopin([
			() => Response.json({ error: code, message: `refused for org/repo` }, { status: 403 }),
		]);
		let folder = await mkdtemp(join(tmpdir(), "chopin-github-refused-"));
		try {
			let asking = githubToken({
				url: server.url,
				machine: MACHINE,
				repository: "org/repo",
				purpose: "planner",
				document: "doc-1",
				folder,
			});
			await expect(asking).rejects.toBeInstanceOf(GitHubRefused);
			await expect(asking).rejects.toThrow(githubRefusal(code, "org/repo"));
			expect(githubRefusal(code, "org/repo")).toContain("org/repo");
			expect(githubRefusal(code, "org/repo")).not.toContain("uses its own GitHub login");
			// Nothing was written for a launch to find.
			expect(existsSync(join(folder, "github"))).toBe(false);
			expect(existsSync(join(folder, "gh"))).toBe(false);
		} finally {
			server.stop();
			await rm(folder, { recursive: true, force: true });
		}
	}
});

test("a token that expires without a renewal is removed, and what used it hears why", async () => {
	let server = chopin([
		issued(`ghs_${"C".repeat(36)}`, Date.now() + 150),
		() => new Response("unavailable", { status: 503 }),
	]);
	let folder = await mkdtemp(join(tmpdir(), "chopin-github-lapse-"));
	try {
		let github = await githubToken({
			url: server.url,
			machine: MACHINE,
			repository: "org/repo",
			purpose: "run",
			run: "run-1",
			folder,
			renewBeforeMs: 100,
		});
		for (let i = 0; i < 300 && !github.expired.aborted; i++) await Bun.sleep(10);
		expect(github.expired.aborted).toBe(true);
		expect((github.expired.reason as Error).message).toBe(githubExpired("org/repo"));
		expect(existsSync(github.file)).toBe(false);
		expect(existsSync(join(github.config, "hosts.yml"))).toBe(false);
		await github.stop();
	} finally {
		server.stop();
		await rm(folder, { recursive: true, force: true });
	}
});

test("a build's token outlives a Chopin it can't reach: past its expiry nothing pushes with it, and the next renewal writes one again", async () => {
	let renewed = `ghs_${"E".repeat(36)}`;
	let folder = await mkdtemp(join(tmpdir(), "chopin-github-keep-"));
	let gone = () =>
		!existsSync(join(folder, "github")) && !existsSync(join(folder, "gh", "hosts.yml"));
	// Its life starts as Chopin hands it out, and Chopin is out of reach until it has expired and
	// been taken away from where git and gh read it, however many renewals that takes.
	let server = chopin([
		() => issued(`ghs_${"D".repeat(36)}`, Date.now() + 150)(),
		() => gone() ? issued(renewed)() : new Response("unavailable", { status: 503 }),
	]);
	try {
		let github = await githubToken({
			url: server.url,
			machine: MACHINE,
			repository: "org/repo",
			purpose: "run",
			run: "run-1",
			folder,
			renewBeforeMs: 100,
			keepTrying: true,
			retryMs: 20,
		});
		let current = () => readFile(github.file, "utf8").then(text => text.trim(), () => "");
		for (let i = 0; i < 300 && await current() !== renewed; i++) await Bun.sleep(10);
		// The expired token was taken away while Chopin was out of reach, and the run went on.
		expect(await current()).toBe(renewed);
		expect(github.expired.aborted).toBe(false);
		expect(await readFile(join(github.config, "hosts.yml"), "utf8")).toContain(renewed);
		await github.stop();
	} finally {
		server.stop();
		await rm(folder, { recursive: true, force: true });
	}
});

test("a build's token is taken away the moment it expires without a renewal, however long until the next try", async () => {
	// Its life starts as Chopin hands it out.
	let expiresAt = 0;
	let server = chopin([
		() => issued(`ghs_${"J".repeat(36)}`, expiresAt = Date.now() + 200)(),
		() => new Response("unavailable", { status: 503 }),
	]);
	let folder = await mkdtemp(join(tmpdir(), "chopin-github-expiry-"));
	let removed = removals(join(folder, "github"), join(folder, "gh", "hosts.yml"));
	try {
		let github = await githubToken({
			url: server.url,
			machine: MACHINE,
			repository: "org/repo",
			purpose: "run",
			run: "run-1",
			folder,
			renewBeforeMs: 100,
			keepTrying: true,
			retryMs: 5_000,
		});
		let hosts = join(github.config, "hosts.yml");
		for (let i = 0; i < 300 && (existsSync(github.file) || existsSync(hosts)); i++) {
			await Bun.sleep(10);
		}
		// Expired, with the next try seconds away: nothing can push with it meanwhile.
		expect(existsSync(github.file)).toBe(false);
		expect(existsSync(hosts)).toBe(false);
		expect(github.expired.aborted).toBe(false);
		// Its renewal failed, and it stayed until it expired.
		expect(removed.asked.map(({ path }) => path)).toContain(github.file);
		expect(removed.before(expiresAt)).toEqual([]);
		removed.restore();
		await github.stop();
	} finally {
		removed.restore();
		server.stop();
		await rm(folder, { recursive: true, force: true });
	}
});

test("a build's token Chopin refuses to renew for good stops the build, saying why", async () => {
	let server = chopin([
		issued(`ghs_${"F".repeat(36)}`, Date.now() + 150),
		() => Response.json({ error: "repository-forbidden", message: "refused" }, { status: 403 }),
	]);
	let folder = await mkdtemp(join(tmpdir(), "chopin-github-withdrawn-"));
	try {
		let github = await githubToken({
			url: server.url,
			machine: MACHINE,
			repository: "org/repo",
			purpose: "run",
			run: "run-1",
			folder,
			renewBeforeMs: 100,
			keepTrying: true,
		});
		for (let i = 0; i < 300 && !github.expired.aborted; i++) await Bun.sleep(10);
		expect((github.expired.reason as Error).message).toBe(
			githubWithdrawn("org/repo", "repository-forbidden"),
		);
		expect(existsSync(github.file)).toBe(false);
		await github.stop();
	} finally {
		server.stop();
		await rm(folder, { recursive: true, force: true });
	}
});

test("a build's token that can't be removed as it expires, or as Chopin refuses it for good, is said and left, and the build goes on", async () => {
	let folder = await mkdtemp(join(tmpdir(), "chopin-github-busy-"));
	// Nothing either launch's files are in can be removed, from before its first token is written.
	let busy = busyRemoving(join(folder, "expiring"), join(folder, "refused"));
	// Each token's life starts as Chopin hands it out. Chopin is out of reach until the first has
	// expired and its removal was refused, then renews it: the expiry is never raced by the renewal.
	let expired = () => busy.said.some(line => line.includes(join(folder, "expiring", "github")));
	let expiring = chopin([
		() => issued(`ghs_${"B".repeat(36)}`, Date.now() + 200)(),
		() =>
			expired()
				? issued(`ghs_${"N".repeat(36)}`)()
				: new Response("unavailable", { status: 503 }),
	]);
	let refused = chopin([
		() => issued(`ghs_${"R".repeat(36)}`, Date.now() + 150)(),
		() => Response.json({ error: "repository-forbidden", message: "refused" }, { status: 403 }),
	]);
	let within = async (check: () => boolean | Promise<boolean>) => {
		for (let i = 0; i < 500 && !await check(); i++) await Bun.sleep(10);
	};
	let renewed = `ghs_${"N".repeat(36)}`;
	try {
		let github = await githubToken({
			url: expiring.url,
			machine: MACHINE,
			repository: "org/repo",
			purpose: "run",
			run: "run-1",
			folder: join(folder, "expiring"),
			renewBeforeMs: 100,
			keepTrying: true,
			retryMs: 400,
		});
		let ended = await githubToken({
			url: refused.url,
			machine: MACHINE,
			repository: "org/repo",
			purpose: "run",
			run: "run-2",
			folder: join(folder, "refused"),
			renewBeforeMs: 100,
			keepTrying: true,
		});
		let leftOne =
			`chopin couldn't remove ${github.file} (EBUSY: resource busy or locked, rm '${github.file}'), and left it.`;
		// Its expiry can't take it away: said, and the next renewal writes its successor.
		await within(async () =>
			busy.said.includes(leftOne) && (await readFile(github.file, "utf8")).trim() === renewed
		);
		expect(busy.said).toContain(leftOne);
		expect((await readFile(github.file, "utf8")).trim()).toBe(renewed);
		// Refused for good: what used it still hears why, though its files stay.
		await within(() => ended.expired.aborted);
		expect((ended.expired.reason as Error).message).toBe(
			githubWithdrawn("org/repo", "repository-forbidden"),
		);
		expect(busy.said).toContain(
			`chopin couldn't remove ${ended.file} (EBUSY: resource busy or locked, rm '${ended.file}'), and left it.`,
		);
		busy.restore();
		await github.stop();
		await ended.stop();
	} finally {
		busy.restore();
		expiring.stop();
		refused.stop();
		await rm(folder, { recursive: true, force: true });
	}
});

test("a renewal on its way when the build ends writes nothing", async () => {
	let release!: () => void;
	let held = new Promise<void>(resolve => release = resolve);
	let calls = 0;
	let server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			await request.json();
			if (++calls === 1) return issued(`ghs_${"G".repeat(36)}`, Date.now() + 120)();
			await held;
			return issued(`ghs_${"H".repeat(36)}`)();
		},
	});
	let folder = await mkdtemp(join(tmpdir(), "chopin-github-stop-"));
	try {
		let github = await githubToken({
			url: `http://127.0.0.1:${server.port}`,
			machine: MACHINE,
			repository: "org/repo",
			purpose: "run",
			run: "run-1",
			folder,
			renewBeforeMs: 100,
			keepTrying: true,
		});
		for (let i = 0; i < 100 && calls < 2; i++) await Bun.sleep(10);
		expect(calls).toBe(2);
		await github.stop();
		release();
		await Bun.sleep(50);
		expect(existsSync(github.file)).toBe(false);
		expect(github.secrets()).toEqual([`ghs_${"G".repeat(36)}`]);
	} finally {
		release();
		server.stop(true);
		await rm(folder, { recursive: true, force: true });
	}
});

test(
	"a token that revokes nothing, as a Planner's, gives up a renewal on its way the moment it stops",
	async () => {
		let asked = Promise.withResolvers<void>();
		let given = Promise.withResolvers<void>();
		let calls = 0;
		let server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				await request.json();
				if (++calls === 1) return issued(`ghs_${"R".repeat(36)}`, Date.now() + 200)();
				request.signal.addEventListener("abort", () => given.resolve());
				asked.resolve();
				await new Promise(() => {});
				return new Response(null, { status: 500 });
			},
		});
		let folder = await mkdtemp(join(tmpdir(), "chopin-github-planner-stop-"));
		try {
			let github = await githubToken({
				url: `http://127.0.0.1:${server.port}`,
				machine: MACHINE,
				repository: "org/repo",
				purpose: "planner",
				document: "D_1",
				folder,
				renewBeforeMs: 100,
			});
			await asked.promise;
			await github.stop();
			let gave = await Promise.race([
				given.promise.then(() => "given up"),
				Bun.sleep(3000).then(() => "still asking"),
			]);
			expect(gave).toBe("given up");
		} finally {
			server.stop(true);
			await rm(folder, { recursive: true, force: true });
		}
	},
	30_000,
);

test("a token stopped twice revokes each token once", async () => {
	let token = `ghs_${"S".repeat(36)}`;
	let server = chopin([issued(token)]);
	let folder = await mkdtemp(join(tmpdir(), "chopin-github-twice-"));
	let revocation = ended("GitHub tokens weren't revoked");
	try {
		let github = await githubToken({
			url: server.url,
			machine: MACHINE,
			repository: "org/repo",
			purpose: "run",
			run: "run-1",
			folder,
			keepTrying: true,
			revoke: async value => revocation.add(value),
		});
		await github.stop();
		await github.stop();
		expect(revocation.values).toEqual([token]);
	} finally {
		server.stop();
		await rm(folder, { recursive: true, force: true });
	}
});

test("a launch inherits none of the machine's GitHub setup, and keeps everything else", () => {
	let inherited = {
		PATH: "/usr/bin",
		HOME: "/home/person",
		GH_TOKEN: "decoy",
		GH_HOST: "github.example",
		GH_ENTERPRISE_TOKEN: "decoy",
		GH_CONFIG_DIR: "/home/person/.config/gh",
		GITHUB_TOKEN: "decoy",
		GITHUB_ENTERPRISE_TOKEN: "decoy",
		GIT_ASKPASS: "/usr/bin/askpass",
		SSH_ASKPASS: "/usr/bin/askpass",
		SSH_AUTH_SOCK: "/tmp/agent.sock",
		GIT_SSH: "ssh",
		GIT_SSH_COMMAND: "ssh -i key",
		GIT_CONFIG_COUNT: "1",
		GIT_CONFIG_KEY_0: "credential.helper",
		GIT_CONFIG_VALUE_0: "store",
		GIT_CONFIG_GLOBAL: "/home/person/.gitconfig",
		GIT_AUTHOR_EMAIL: "person@example.test",
		CHOPIN_GITHUB_TOKEN: "ghs_stale",
		CHOPIN_GITHUB_TOKEN_FILE: "/tmp/stale-github",
		CHOPIN_GITHUB_TOKEN_EXPIRES_AT: "2026-01-01T00:00:00.000Z",
		CHOPIN_GITHUB_TOOLS: "1",
		COPILOT_GITHUB_TOKEN: "model-login",
		CHOPIN_URL: "https://chopin.example",
	};
	expect(withoutGitHub(inherited)).toEqual({
		PATH: "/usr/bin",
		HOME: "/home/person",
		// A model provider's own login is the agent's, not a way to the repository.
		COPILOT_GITHUB_TOKEN: "model-login",
		CHOPIN_URL: "https://chopin.example",
	});
	expect(inheritsGitHub("gh_token")).toBe(true);
	expect(inheritsGitHub("chopin_github_tools")).toBe(true);
	expect(inheritsGitHub("chopin_github_token")).toBe(true);
	expect(inheritsGitHub("chopin_github_token_file")).toBe(true);
	expect(inheritsGitHub("chopin_github_token_expires_at")).toBe(true);
});

test("gitRelayCredentials with a key names the relay by its keyless URL and sends the key in a header to that URL alone, following no redirect, and straight to a relay on loopback", () => {
	let key = "r".repeat(43);
	let env = gitRelayCredentials("http://host.chopin.internal:43210/git", "org/repo", [], key);
	let entries = Array.from(
		{ length: Number(env.GIT_CONFIG_COUNT) },
		(_, index) => [env[`GIT_CONFIG_KEY_${index}`], env[`GIT_CONFIG_VALUE_${index}`]],
	);
	expect(entries).toContainEqual([
		"url.http://host.chopin.internal:43210/git/org/repo.insteadOf",
		"https://github.com/org/repo",
	]);
	expect(entries).toContainEqual([
		"http.http://host.chopin.internal:43210/git/.extraHeader",
		`x-chopin-relay-key: ${key}`,
	]);
	expect(entries).toContainEqual([
		"http.http://host.chopin.internal:43210/git/.followRedirects",
		"false",
	]);
	expect(entries.filter(([name, value]) => `${name}=${value}`.includes(key))).toEqual([
		["http.http://host.chopin.internal:43210/git/.extraHeader", `x-chopin-relay-key: ${key}`],
	]);
	expect(entries.map(([name]) => name)).not.toContain(
		"http.http://host.chopin.internal:43210/git/.proxy",
	);
	let loopback = gitRelayCredentials("http://127.0.0.1:43210/git", "org/repo", [], key);
	expect(
		Object.entries(loopback).filter(([, value]) =>
			value === "http.http://127.0.0.1:43210/git/.proxy"
		).length,
	).toBe(1);
	let proxyAt = Object.entries(loopback).find(([, value]) =>
		value === "http.http://127.0.0.1:43210/git/.proxy"
	)![0].replace("KEY", "VALUE");
	expect(loopback[proxyAt]).toBe("");
	let keyed = gitRelayCredentials("http://host.chopin.internal:43210/k/git", "org/repo");
	expect(
		Object.keys(keyed).filter(name => name.startsWith("GIT_CONFIG_KEY_")).map(name => keyed[name]),
	).not.toContainEqual(
		expect.stringContaining(".extraHeader"),
	);
});

test("githubToolsEnvironment sets CHOPIN_GITHUB_TOOLS=1, commit identity, and git relay rules without any App token", () => {
	let env = githubToolsEnvironment(
		{ identity: BOT, starter: STARTER },
		"org/repo",
		"http://127.0.0.1:43210/git/abc",
	);
	expect(env).toMatchObject({
		CHOPIN_GITHUB_TOOLS: "1",
		GH_PROMPT_DISABLED: "1",
		GIT_TERMINAL_PROMPT: "0",
		GIT_SSH_COMMAND: "false",
		GIT_AUTHOR_NAME: BOT.name,
		GIT_AUTHOR_EMAIL: BOT.email,
		GIT_COMMITTER_NAME: BOT.name,
		GIT_COMMITTER_EMAIL: BOT.email,
		CHOPIN_STARTER_LOGIN: STARTER.login,
		CHOPIN_STARTER_NAME: STARTER.name,
		CHOPIN_STARTER_EMAIL: STARTER.email,
	});
	expect(env.GH_CONFIG_DIR).toBeUndefined();
	expect(env.CHOPIN_GITHUB_TOKEN_FILE).toBeUndefined();
	expect(env.CHOPIN_GITHUB_TOKEN).toBeUndefined();
	expect(env.CHOPIN_GITHUB_TOKEN_EXPIRES_AT).toBeUndefined();
	expect(env.GH_TOKEN).toBeUndefined();
	expect(env.GITHUB_TOKEN).toBeUndefined();
	expect(
		Object.values(env).some(value => value.includes("http://127.0.0.1:43210/git/abc/org/repo")),
	).toBe(true);
	expect(Object.values(env).some(value => value.includes("x-access-token"))).toBe(false);
});

test.skipIf(process.platform === "win32")(
	"under a launch's environment, a commit is made as Chopin's App, unsigned, and the repository's SSH address goes over https, whatever the person's configuration says",
	async () => {
		let folder = await mkdtemp(join(tmpdir(), "chopin-github-identity-"));
		try {
			let helper = join(folder, "helper-ran");
			let global = join(folder, "gitconfig");
			await writeFile(
				global,
				[
					"[user]",
					"\tname = Decoy Person",
					"\temail = decoy@example.test",
					"[commit]",
					"\tgpgsign = true",
					"[tag]",
					"\tgpgsign = true",
					"[gpg]",
					"\tprogram = /bin/false",
					"[credential]",
					`\thelper = "!touch '${helper}'; echo password=theirs; :"`,
					'[url "git@github.com:"]',
					"\tinsteadOf = https://github.com/",
					"\tpushInsteadOf = https://github.com/",
					"",
				].join("\n"),
			);
			let tokens = join(folder, "tokens");
			await mkdir(join(tokens, "gh"), { recursive: true });
			await writeFile(join(tokens, "github"), `ghs_${"D".repeat(36)}\n`);
			let env = githubEnvironment({
				token: `ghs_${"D".repeat(36)}`,
				expiresAt: Date.now() + 3_600_000,
				file: join(tokens, "github"),
				config: join(tokens, "gh"),
				identity: BOT,
				starter: STARTER,
				expired: new AbortController().signal,
				secrets: () => [],
				stop: async () => {},
			}, "org/repo");
			expect(env).toMatchObject({
				GH_CONFIG_DIR: join(tokens, "gh"),
				GIT_SSH_COMMAND: "false",
				CHOPIN_GITHUB_TOKEN_FILE: join(tokens, "github"),
				CHOPIN_STARTER_LOGIN: STARTER.login,
				CHOPIN_STARTER_NAME: STARTER.name,
				CHOPIN_STARTER_EMAIL: STARTER.email,
			});
			expect(Object.keys(env).filter(name => /^(GH|GITHUB)_TOKEN$/.test(name))).toEqual([]);
			let repo = join(folder, "repo");
			await mkdir(repo);
			git(repo, global, {}, "init", "-q");
			git(repo, global, {}, "remote", "add", "origin", "git@github.com:org/repo.git");
			let committed = git(repo, global, env, "commit", "-q", "--allow-empty", "-m", "change");
			expect(committed.stderr).toBe("");
			let made = git(repo, global, env, "log", "-1", "--format=%an <%ae>|%cn <%ce>|%G?");
			let bot = `${BOT.name} <${BOT.email}>`;
			expect(made.stdout.trim()).toBe(`${bot}|${bot}|N`);
			expect(git(repo, global, env, "remote", "get-url", "--push", "origin").stdout.trim())
				.toBe("https://github.com/org/repo.git");
			expect(git(repo, global, env, "credential", "fill").stdout).toContain(
				`password=ghs_${"D".repeat(36)}`,
			);
			expect(existsSync(helper)).toBe(false);
		} finally {
			await rm(folder, { recursive: true, force: true });
		}
	},
);

test("a renewal that lands as the token expires is never taken away by that expiry", async () => {
	let renewed = `ghs_${"L".repeat(36)}`;
	let first = Date.now() + 120;
	let server = chopin([
		issued(`ghs_${"K".repeat(36)}`, first),
		// Answered right as the first token expires, so the expiry and the renewal meet.
		() => {
			let wait = first - Date.now();
			return wait > 0 ? new Response(null, { status: 503 }) : issued(renewed)();
		},
	]);
	let folder = await mkdtemp(join(tmpdir(), "chopin-github-race-"));
	try {
		let github = await githubToken({
			url: server.url,
			machine: MACHINE,
			repository: "org/repo",
			purpose: "run",
			run: "run-1",
			folder,
			renewBeforeMs: 100,
			keepTrying: true,
			retryMs: 1,
		});
		let current = () => readFile(github.file, "utf8").then(text => text.trim(), () => "");
		for (let i = 0; i < 100 && await current() !== renewed; i++) await Bun.sleep(5);
		await Bun.sleep(100);
		expect((await readFile(github.file, "utf8")).trim()).toBe(renewed);
		expect(await readFile(join(github.config, "hosts.yml"), "utf8")).toContain(renewed);
		await github.stop();
	} finally {
		server.stop();
		await rm(folder, { recursive: true, force: true });
	}
});

test(
	"a build's tokens still valid when it ends are revoked at GitHub, tried again until GitHub answers, without holding up its end",
	async () => {
		let first = `ghs_${"M".repeat(36)}`;
		let second = `ghs_${"N".repeat(36)}`;
		let server = chopin([issued(first, Date.now() + 1200), issued(second)]);
		let folder = await mkdtemp(join(tmpdir(), "chopin-github-revoke-"));
		let revocation = ended("GitHub tokens weren't revoked");
		let attempts = 0;
		try {
			let github = await githubToken({
				url: server.url,
				machine: MACHINE,
				repository: "org/repo",
				purpose: "run",
				run: "run-1",
				folder,
				renewBeforeMs: 1000,
				keepTrying: true,
				retryMs: 20,
				revoke: async token => {
					// GitHub is out of reach at first, and slow to say so.
					if (++attempts <= 2) {
						await Bun.sleep(50);
						throw new Error("fetch failed");
					}
					revocation.add(token);
				},
			});
			let current = () => readFile(github.file, "utf8").then(text => text.trim(), () => "");
			for (let i = 0; i < 100 && await current() !== second; i++) await Bun.sleep(10);
			expect(await current()).toBe(second);
			// Nothing is revoked while the build runs: the token a renewal replaced lapses on its own.
			expect(attempts).toBe(0);
			await github.stop();
			expect(revocation.values).toEqual([]);
			await revocation.of([first, second]);
			expect(revocation.values.sort()).toEqual([first, second].sort());
		} finally {
			server.stop();
			await rm(folder, { recursive: true, force: true });
		}
	},
	30_000,
);

test(
	"a renewal on its way when a build ends is revoked once Chopin answers it, and the end doesn't wait for it",
	async () => {
		let first = `ghs_${"P".repeat(36)}`;
		let second = `ghs_${"Q".repeat(36)}`;
		let asked = Promise.withResolvers<void>();
		let answer = Promise.withResolvers<void>();
		// Chopin mints the renewal's token at once, and is slow to send it.
		let server = chopin([issued(first, Date.now() + 1000), async () => {
			asked.resolve();
			await answer.promise;
			return issued(second)();
		}]);
		let folder = await mkdtemp(join(tmpdir(), "chopin-github-renewing-"));
		let revocation = ended("GitHub tokens weren't revoked");
		try {
			let github = await githubToken({
				url: server.url,
				machine: MACHINE,
				repository: "org/repo",
				purpose: "run",
				run: "run-1",
				folder,
				renewBeforeMs: 1000,
				keepTrying: true,
				retryMs: 20,
				revoke: async token => revocation.add(token),
			});
			await asked.promise;
			let ended = await Promise.race([
				github.stop().then(() => "stopped"),
				Bun.sleep(2000).then(() => "waiting"),
			]);
			expect(ended).toBe("stopped");
			await revocation.of([first]);
			answer.resolve();
			await revocation.of([second]);
		} finally {
			answer.resolve();
			server.stop();
			await rm(folder, { recursive: true, force: true });
		}
	},
	30_000,
);

test("a build's token whose renewal can't be written is still taken away the moment it expires", async () => {
	let folder = await mkdtemp(join(tmpdir(), "chopin-github-unwritten-"));
	let blocked = `${join(folder, "github")}.${process.pid}.tmp`;
	let expiresAt = 0;
	let answer = Promise.withResolvers<void>();
	let server = chopin([
		// Its life starts as Chopin hands it out.
		() => issued(`ghs_${"P".repeat(36)}`, expiresAt = Date.now() + 1000)(),
		// The renewed token can't be written where the token goes.
		async () => {
			await mkdir(blocked);
			return issued(`ghs_${"Q".repeat(36)}`)();
		},
		// Later renewals aren't answered until it is gone, so only its expiry can take it away.
		async () => {
			await answer.promise;
			return new Response("unavailable", { status: 503 });
		},
	]);
	let removed = removals(join(folder, "github"), join(folder, "gh", "hosts.yml"));
	try {
		let github = await githubToken({
			url: server.url,
			machine: MACHINE,
			repository: "org/repo",
			purpose: "run",
			run: "run-1",
			folder,
			renewBeforeMs: 800,
			keepTrying: true,
			retryMs: 5_000,
		});
		let hosts = join(github.config, "hosts.yml");
		let waiting = () => existsSync(github.file) || existsSync(hosts) || server.asked.length < 2;
		for (let i = 0; i < 300 && waiting(); i++) await Bun.sleep(10);
		expect(existsSync(github.file)).toBe(false);
		expect(existsSync(hosts)).toBe(false);
		expect(server.asked.length).toBeGreaterThanOrEqual(2);
		// Not before it expired, as its renewal failed to be written.
		expect(removed.asked.map(({ path }) => path)).toContain(github.file);
		expect(removed.before(expiresAt)).toEqual([]);
		answer.resolve();
		removed.restore();
		await rm(blocked, { recursive: true });
		await github.stop();
	} finally {
		answer.resolve();
		removed.restore();
		server.stop();
		await rm(folder, { recursive: true, force: true });
	}
});

test("a renewed token that arrives already expired, as when clocks disagree, is not asked for again at once", async () => {
	let server = chopin([
		issued(`ghs_${"R".repeat(36)}`, Date.now() + 100),
		issued(`ghs_${"S".repeat(36)}`, Date.now() - 60_000),
	]);
	let folder = await mkdtemp(join(tmpdir(), "chopin-github-skew-"));
	try {
		let github = await githubToken({
			url: server.url,
			machine: MACHINE,
			repository: "org/repo",
			purpose: "run",
			run: "run-1",
			folder,
			renewBeforeMs: 100,
			keepTrying: true,
			retryMs: 50,
		});
		await Bun.sleep(400);
		// The first renewal comes at about 50 ms; after it, none sooner than 50 ms apart.
		expect(server.asked.length).toBeGreaterThanOrEqual(2);
		expect(server.asked.length).toBeLessThanOrEqual(10);
		expect(github.expired.aborted).toBe(false);
		await github.stop();
	} finally {
		server.stop();
		await rm(folder, { recursive: true, force: true });
	}
});

test("a revocation GitHub answers through a redirect is never taken as ended", async () => {
	let asked: string[] = [];
	await withGitHubApi(redirectedRevocation(asked), async () => {
		await expect(revokeGitHubToken("ghs_redirected")).rejects.toThrow();
	});
	expect(asked).toEqual(["DELETE /installation/token"]);

	await withGitHubApi(() => new Response(null, { status: 401 }), async () => {
		await revokeGitHubToken("ghs_unknown");
	});
});
