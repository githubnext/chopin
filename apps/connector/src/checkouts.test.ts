import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { checkouts, cloneBaseSource } from "./checkouts";
import { gitCredentials, type GitHubToken } from "./github-token";
import { BOT } from "./testing/github-grant";
import { git } from "./workspace";

const TOKEN = "ghu_MachineToken0123456789";

/** A repository with one commit whose origin is github.com/`repository`. */
async function repository(
	parent: string,
	name: string,
	origin: string,
	url = `https://github.com/${origin}.git`,
) {
	let root = join(parent, name);
	await mkdir(root, { recursive: true });
	git(root, "init", "--quiet", "--initial-branch=main");
	git(root, "config", "user.name", "Fixture");
	git(root, "config", "user.email", "fixture@example.test");
	git(root, "remote", "add", "origin", url);
	await writeFile(join(root, "README.md"), `${origin}\n`);
	git(root, "add", ".");
	git(root, "commit", "--quiet", "-m", "fixture");
	return root;
}

/**
 * A machine whose GitHub is local. A `git` first on PATH logs every command line and the credential
 * configuration in its environment, and the URL git would use for each github.com address it is
 * given, under the configuration it runs with. It then does the work against bare repositories
 * here: a clone of an https github.com address, and a fetch of an origin that is one, go to them.
 * The global Git configuration is the person's: `global` is added to it.
 */
async function localGitHub(global = "") {
	let scratch = await realpath(await mkdtemp(join(tmpdir(), "chopin-checkouts-")));
	let remotes = join(scratch, "remotes");
	// GitHub's names are case-insensitive; these bare repositories aren't, so both spellings.
	for (let name of ["org/repo", "org/other", "Org/Other"]) {
		let source = await repository(join(scratch, "sources"), name, name);
		spawnSync("git", ["clone", "--quiet", "--bare", source, join(remotes, `${name}.git`)]);
	}
	let globalFile = join(scratch, "gitconfig");
	await writeFile(globalFile, `[user]\n\tname = Global Person\n${global}`);
	let bin = join(scratch, "bin");
	let log = join(scratch, "git.log");
	let urls = join(scratch, "urls.log");
	await mkdir(bin);
	let real = Bun.which("git")!;
	let github = "https://github.com/";
	await writeFile(
		join(bin, "git"),
		`#!/bin/sh\nprintf '%s\\t%s\\t%s\\n' "$*" "$GIT_CONFIG_KEY_1" "$GIT_TERMINAL_PROMPT" >> '${log}'\n`
			+ `for a in "$@"; do case "$a" in ${github}*) `
			+ `printf '%s\\t%s\\n' "$a" "$('${real}' ls-remote --get-url "$a")" >> '${urls}';; esac; done\n`
			+ `if [ "$1" = clone ]; then\n`
			+ `  n=$#; orig=; while [ $n -gt 0 ]; do a="$1"; shift; case "$a" in ${github}*) orig="$a"; `
			+ `a="file://${remotes}/\${a#${github}}";; esac; set -- "$@" "$a"; n=$((n-1)); done\n`
			+ `  eval "dest=\\\${$#}"; '${real}' "$@" || exit $?\n`
			+ `  [ -z "$orig" ] || '${real}' -C "$dest" remote set-url origin "$orig"\n`
			+ `  exit 0\n`
			+ `elif [ "$1" = fetch ]; then\n`
			+ `  raw=$('${real}' config --get remote.origin.url); case "$raw" in ${github}*) `
			+ `printf 'origin\\t%s\\n' "$('${real}' remote get-url origin)" >> '${urls}'; `
			+ `n=$#; while [ $n -gt 0 ]; do a="$1"; shift; [ "$a" != origin ] || a="file://${remotes}/\${raw#${github}}"; `
			+ `set -- "$@" "$a"; n=$((n-1)); done;; esac\n`
			+ `fi\n`
			+ `exec '${real}' "$@"\n`,
	);
	await chmod(join(bin, "git"), 0o755);
	let file = join(scratch, "token");
	await writeFile(file, `${TOKEN}\n`, { mode: 0o600 });
	let token: GitHubToken = {
		token: TOKEN,
		expiresAt: Date.now() + 3_600_000,
		file,
		config: join(scratch, "gh"),
		identity: BOT,
		expired: new AbortController().signal,
		secrets: () => [TOKEN],
		stop: async () => {},
	};
	let saved = {
		PATH: process.env.PATH,
		GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
		GIT_ALLOW_PROTOCOL: process.env.GIT_ALLOW_PROTOCOL,
	};
	process.env.PATH = `${bin}:${process.env.PATH}`;
	process.env.GIT_CONFIG_GLOBAL = globalFile;
	// The remotes here are directories, which the connector's git doesn't use unless its person's
	// environment says it may, as a person's with a mirror of GitHub on disk would.
	process.env.GIT_ALLOW_PROTOCOL = "file:https:http:ssh:git";
	return {
		scratch,
		token,
		log: async () => (await readFile(log, "utf8").catch(() => "")).trim().split("\n"),
		/** Each github.com address git was given, with the URL it would use for it. */
		urls: async () =>
			(await readFile(urls, "utf8").catch(() => "")).trim().split("\n").filter(Boolean)
				.map(line => line.split("\t") as [string, string]),
		async [Symbol.asyncDispose]() {
			process.env.PATH = saved.PATH;
			if (saved.GIT_CONFIG_GLOBAL === undefined) delete process.env.GIT_CONFIG_GLOBAL;
			else process.env.GIT_CONFIG_GLOBAL = saved.GIT_CONFIG_GLOBAL;
			if (saved.GIT_ALLOW_PROTOCOL === undefined) delete process.env.GIT_ALLOW_PROTOCOL;
			else process.env.GIT_ALLOW_PROTOCOL = saved.GIT_ALLOW_PROTOCOL;
			await rm(scratch, { recursive: true, force: true });
		},
	};
}

test.skipIf(process.platform === "win32")(
	"a launch clones its repository with its own token into its own folder",
	async () => {
		await using fixture = await localGitHub();
		let base = join(fixture.scratch, "base");
		let machine = checkouts();
		let launchToken = { ...fixture.token, file: join(fixture.scratch, "launch-token") };
		await writeFile(launchToken.file, `${TOKEN}\n`, { mode: 0o600 });
		let folder = join(base, "guests", "run-1-0123456789ab");
		for (let repository of ["org/repo", "org/other"]) {
			let path = join(folder, repository.split("/")[1]!);
			let guest = await machine.guest(repository, async () => launchToken, path);
			expect(guest.root).toBe(await realpath(path));
			expect(guest.env).toEqual(gitCredentials(launchToken.file, repository));
			// A run's sandbox reads only its git directory: nothing is checked out.
			expect(git(path, "ls-tree", "-r", "--name-only", "HEAD")).toBe("README.md");
			expect(existsSync(join(path, "README.md"))).toBe(false);
			expect(git(path, "config", "--get", "remote.origin.url")).toBe(
				`https://github.com/${repository}.git`,
			);
		}
		// Each cloned anew from GitHub, with the launch's token through the environment alone.
		let after = await fixture.log();
		let cloned = after.filter(line => line.startsWith("clone "));
		expect(cloned).toHaveLength(2);
		expect(after.some(line => line.startsWith("fetch "))).toBe(false);
		for (let line of cloned) {
			expect(line).toContain("https://github.com/org/");
			expect(line.split("\t").slice(1)).toEqual(["credential.https://github.com.helper", "0"]);
		}
		expect(after.join("\n")).not.toContain(TOKEN);
		// A Planner's checkout has its files, which it reads.
		let planner = join(folder, "planner");
		await machine.guest("org/repo", async () => launchToken, planner, true);
		expect(await readFile(join(planner, "README.md"), "utf8")).toBe("org/repo\n");
	},
);

test.skipIf(process.platform === "win32")(
	"a pool base clone keeps the pinned commit available without saving its credential",
	async () => {
		await using fixture = await localGitHub();
		let source = join(fixture.scratch, "sources", "org", "repo");
		let pinned = git(source, "rev-parse", "HEAD");
		await writeFile(join(source, "new-file"), "later\n");
		git(source, "add", "new-file");
		git(source, "commit", "--quiet", "-m", "a later version");
		git(source, "push", "--quiet", join(fixture.scratch, "remotes", "org", "repo.git"), "main");
		let target = join(fixture.scratch, "checkout");
		let base = await cloneBaseSource(
			"org/repo",
			pinned,
			fixture.token.file,
			target,
			AbortSignal.timeout(3000),
		);
		expect(base.origin).toBe("https://github.com/org/repo.git");
		expect(base.source).toBe(join(target, ".git"));
		expect(git(target, "rev-parse", "refs/heads/chopin-base")).toBe(pinned);
		expect(git(target, "rev-parse", "HEAD")).not.toBe(pinned);
		expect(await readFile(join(base.source, "config"), "utf8")).not.toContain(TOKEN);
		expect((await fixture.log()).join("\n")).not.toContain(TOKEN);
	},
);

/**
 * A rewrite of `name`'s whole URL to one carrying a token of someone's, which is longer, so
 * stronger, than any rule of chopin's own for it.
 */
function ownerRewrite(name: string) {
	return `[url "https://owner:ghp_owner0123456789@github.com/${name}.git"]\n`
		+ `\tinsteadOf = https://github.com/${name}.git\n`;
}

test.skipIf(process.platform === "win32")(
	"a launch's clone uses none of the machine's git configuration: not a URL rewrite with a token, nor its headers",
	async () => {
		// A token of someone's in a rewrite of each repository's whole URL (see `ownerRewrite`).
		await using fixture = await localGitHub(
			ownerRewrite("org/other") + ownerRewrite("org/repo")
				+ "[http]\n\textraHeader = Authorization: Bearer the-owner-s-token\n",
		);
		let base = join(fixture.scratch, "base");
		let machine = checkouts();
		let token = async () => fixture.token;
		// That configuration rewrites the URL for anything that reads it.
		expect(
			spawnSync("git", ["ls-remote", "--get-url", "https://github.com/org/repo.git"], {
				encoding: "utf8",
			}).stdout,
		).toContain("ghp_owner");
		let before = (await fixture.urls()).length;
		let path = join(base, "guests", "run-1-0123456789ab", "repo");
		await machine.guest("org/repo", token, path);
		let guest = (await fixture.urls()).slice(before);
		expect(guest).toEqual([["https://github.com/org/repo.git", "https://github.com/org/repo.git"]]);
		expect(git(path, "config", "--get", "remote.origin.url")).toBe(
			"https://github.com/org/repo.git",
		);
	},
);

test("a clone through a git relay that fails says why without the relay's key", async () => {
	let key = "relaykey0123456789abcdefghijklmnopqrstuvwxyz";
	let path = join(await mkdtemp(join(tmpdir(), "chopin-relay-clone-")), "repo");
	let failed = await checkouts().guest(
		"org/repo",
		async () => Promise.reject(new Error("no token")),
		path,
		false,
		{
			baseUrl: `http://127.0.0.1:9/${key}/git`,
			key,
		},
	).then(() => undefined, (error: Error) => error);
	expect(failed?.message).toStartWith("Couldn't clone org/repo (");
	expect(failed?.message).not.toContain(key);
});
