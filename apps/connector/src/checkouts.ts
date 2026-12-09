import { mkdir, realpath, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { redacted } from "./terminal-text";
import { gitAsync } from "./git-host";
import { gitCredentials, type GitHubToken, gitRelayCredentials } from "./github-token";

/** What a launch's work in a repository runs from, and how its git commands reach GitHub. */
export type Resolved = {
	root: string;
	/** Credential configuration for git through the environment. */
	env: Record<string, string>;
};

const REPOSITORY = /^[\w.-]+\/[\w.-]+$/;

/** `repository`'s name, refused unless it is `owner/name` of GitHub's characters, neither all dots. */
function checkedRepository(repository: string) {
	let [owner = "", name = ""] = repository.split("/");
	if (!REPOSITORY.test(repository) || /^\.+$/.test(owner) || /^\.+$/.test(name)) {
		throw new Error(`Chopin named an invalid repository, ${repository}.`);
	}
	return repository;
}

/** Where git reaches `repository` on GitHub: over HTTPS, never SSH (see `gitCredentials`). */
function githubUrl(repository: string) {
	let [owner = "", name = ""] = repository.split("/");
	return `https://github.com/${owner}/${name}.git`;
}

/**
 * Clones `repository` with the credential configuration `env` gives, `alone`: with none of the
 * machine's or the system's git configuration, which could name credentials or a filter to run,
 * and no filter. A failure says what of it failed, without any credential.
 */
async function cloned(
	repository: string,
	env: Record<string, string>,
	args: string[],
	signal?: AbortSignal,
	secrets: string[] = [],
) {
	try {
		await gitAsync(["clone", "--quiet", ...args], {
			alone: true,
			noFilters: true,
			env: { ...process.env, ...env, GIT_TERMINAL_PROMPT: "0" },
			timeout: 30 * 60_000,
			maxBuffer: 16 * 1024 * 1024,
			signal,
		});
	} catch (error) {
		let stderr = String((error as { stderr?: unknown }).stderr ?? "").trim();
		let lines = stderr.split("\n");
		let detail = redacted(
			lines.find(line => line.startsWith("fatal:")) ?? (lines.at(-1) || (error as Error).message),
			secrets,
		);
		throw new Error(`Couldn't clone ${repository} (${detail}).`, { cause: error });
	}
}

/**
 * Where a launch's work runs: a clone of its own of the work's repository (see `guests.ts`), made
 * with the launch's own GitHub token, which reaches git through a credential helper in the
 * environment that reads its 0600 file, never through a command line or the clone's own
 * configuration.
 */
export function checkouts() {
	return {
		/**
		 * The checkout for a launch in `repository`: a clone of its own at `path`, made with the
		 * launch's own token, `token`. Its files are checked out only where its launch reads them
		 * (`files`, a Planner's checkout); a run's sandbox clones from the git directory alone. The
		 * launch removes it when it ends.
		 */
		async guest(
			repository: string,
			token: () => Promise<GitHubToken>,
			path: string,
			files = false,
			relay?: { baseUrl: string; key?: string },
		): Promise<Resolved> {
			checkedRepository(repository);
			let env = relay
				? gitRelayCredentials(relay.baseUrl, repository, [], relay.key)
				: gitCredentials((await token()).file, repository);
			await rm(path, { recursive: true, force: true });
			await mkdir(dirname(path), { recursive: true, mode: 0o700 });
			await cloned(
				repository,
				env,
				[
					...files ? [] : ["--no-checkout"],
					"--",
					githubUrl(repository),
					path,
				],
				undefined,
				relay?.key ? [relay.key] : [],
			);
			return { root: await realpath(path), env };
		},
	};
}

export async function cloneBaseSource(
	repository: string,
	commit: string,
	file: string,
	path: string,
	signal: AbortSignal,
) {
	checkedRepository(repository);
	if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error("The base job did not name a commit.");
	let origin = githubUrl(repository);
	let env = gitCredentials(file, repository, [["http.followRedirects", "false"]]);
	await cloned(repository, env, ["--no-checkout", "--", origin, path], signal);
	let options = {
		cwd: path,
		alone: true,
		noFilters: true,
		signal,
		timeout: 120_000,
		env: { ...process.env, ...env, GIT_TERMINAL_PROMPT: "0" },
	};
	try {
		await gitAsync(["cat-file", "-e", `${commit}^{commit}`], options);
	} catch {
		signal.throwIfAborted();
		await gitAsync(["fetch", "--quiet", "origin", commit], options);
	}
	await gitAsync(["update-ref", "refs/heads/chopin-base", commit], options);
	let { stdout } = await gitAsync(["rev-parse", "--absolute-git-dir"], options);
	return { source: String(stdout).trim(), origin };
}

export type Checkouts = ReturnType<typeof checkouts>;
