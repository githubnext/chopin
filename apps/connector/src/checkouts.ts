import { existsSync } from "node:fs";
import { mkdir, readdir, realpath, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { removePlantedRedirects } from "./git-directories";
import { gitAsync, gitSync } from "./git-host";
import { gitCredentials, type GitHubToken } from "./github-token";
import { CLONES } from "./sandbox-policy";
import { segment, workspace } from "./workspace";
import { redacted } from "./terminal-text";

/** What git says when it reached GitHub over SSH and had nothing to authenticate with. */
const SSH_FAILURE =
	/Could not read from remote repository|Permission denied \(publickey\)|Host key verification failed/i;

/**
 * Why a failed git command went to SSH, when it did: the person's Git configuration rewrites the
 * repository's https URL (`url.<base>.insteadOf`), and the service has no SSH agent. Asked of
 * this process's Git configuration as it is, without the rules `gitCredentials` adds, and only for
 * failures that look like SSH. Undefined when git's own message says it.
 */
export function sshCause(detail: string, repository: string): string | undefined {
	if (!SSH_FAILURE.test(detail)) return undefined;
	let url = `https://github.com/${repository}.git`;
	let asked = gitSync(["ls-remote", "--get-url", url], { timeout: 10_000 });
	let effective = asked.status === 0 ? asked.stdout.trim() : "";
	if (!effective || effective.startsWith("https://")) return undefined;
	return `${detail} Git rewrites ${url} to ${effective} (a url.<base>.insteadOf rule in its configuration), `
		+ "and this service has no SSH agent or key to use it with. Remove that rule, or clone the "
		+ "repository over https and give it with --checkout";
}

/** The checkouts `chopin connect` registered, by GitHub repository (`owner/name`) to their root. */
export type Registered = Record<string, string>;

/** What the work in a repository runs from, and how its git commands reach GitHub, if they must. */
export type Resolved = {
	root: string;
	/** Credential configuration for git through the environment; empty for a registered checkout. */
	env: Record<string, string>;
};

/**
 * Validate each path as a GitHub checkout, by its toplevel, keyed by its origin's repository.
 * Two checkouts of one repository are refused, as the work would not know which to use.
 */
export async function registerCheckouts(paths: string[]): Promise<Registered> {
	let registered: Registered = {};
	for (let path of paths) {
		let info = await workspace(path);
		let same = Object.keys(registered).find(key =>
			key.toLowerCase() === info.repository.toLowerCase()
		);
		if (same && registered[same] !== info.root) {
			throw new Error(
				`${registered[same]} and ${info.root} are both checkouts of ${info.repository}. Give `
					+ "only one of them with --checkout.",
			);
		}
		registered[same ?? info.repository] = info.root;
	}
	return registered;
}

/** Where an on-demand clone of `repository` lives: `<base>/repos/<owner>/<repo>`, lowercase. */
export function clonePath(directory: string, repository: string) {
	let [owner = "", name = ""] = repository.toLowerCase().split("/");
	return join(directory, CLONES, segment(owner), segment(name));
}

/** The clones in `<base>/repos/<owner>/<repo>`, with their repository as their folders name it. */
export async function clones(directory: string) {
	let found: Array<{ repository: string; path: string }> = [];
	let folders = async (path: string) =>
		(await readdir(path, { withFileTypes: true }).catch(() => []))
			.filter(entry => entry.isDirectory() && !entry.name.endsWith(".tmp"))
			.map(entry => entry.name).sort();
	let base = join(directory, CLONES);
	for (let owner of await folders(base)) {
		for (let name of await folders(join(base, owner))) {
			let path = join(base, owner, name);
			if (existsSync(join(path, ".git"))) found.push({ repository: `${owner}/${name}`, path });
		}
	}
	return found;
}

/** Said when work arrives for a repository this machine can't get a checkout of. */
export function noCheckout(repository: string) {
	return `This machine has no checkout of ${repository}, and Chopin gave it no GitHub token to `
		+ `clone one. Run chopin connect --checkout <path> with a clone of ${repository}, then start `
		+ "the work again.";
}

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
 * Runs git `args` for `repository` (a clone or a fetch of it) with the credential configuration
 * `env` gives, in `cwd`; a failure says what of it failed, without any credential. A guest launch's
 * runs `alone`, with none of the person's or the system's git configuration and no filter.
 */
async function gitFor(
	repository: string,
	env: Record<string, string>,
	args: string[],
	cwd?: string,
	alone = false,
) {
	try {
		await gitAsync(args, {
			...(cwd ? { cwd } : {}),
			...alone ? { alone: true, noFilters: true } : {},
			env: { ...process.env, ...env, GIT_TERMINAL_PROMPT: "0" },
			timeout: 30 * 60_000,
			maxBuffer: 16 * 1024 * 1024,
		});
	} catch (error) {
		let stderr = String((error as { stderr?: unknown }).stderr ?? "").trim();
		let lines = stderr.split("\n");
		let detail = redacted(
			lines.find(line => line.startsWith("fatal:")) ?? (lines.at(-1) || (error as Error).message),
		);
		detail = sshCause(detail, repository) ?? detail;
		throw new Error(
			`Couldn't ${args[0] === "clone" ? "clone" : "fetch"} ${repository} (${detail}).`,
			{ cause: error },
		);
	}
}

/**
 * Where a machine's work runs: the registered checkout of the work's repository, else a clone of
 * it in `<base>/repos/<owner>/<repo>`, made on demand over HTTPS and fetched again before each
 * piece of work. The machine's GitHub token, asked for only when a clone is needed, reaches git
 * through a credential helper in the environment that reads its 0600 file, never through a
 * command line or the clone's own configuration. One repository is cloned or fetched at a time.
 */
export function checkouts(options: { directory: string; registered: Registered }) {
	let locks = new Map<string, Promise<unknown>>();
	/** Each clone's clone or fetch under way, by its path: work that arrives meanwhile takes it. */
	let underway = new Map<string, Promise<string>>();
	let locked = async <T>(key: string, action: () => Promise<T>): Promise<T> => {
		let next = (locks.get(key) ?? Promise.resolve()).catch(() => {}).then(action);
		locks.set(key, next);
		try {
			return await next;
		} finally {
			if (locks.get(key) === next) locks.delete(key);
		}
	};
	/** The registered checkout of `repository`, by its key there, else undefined. */
	let registeredAs = (repository: string) =>
		Object.keys(options.registered).find(name => name.toLowerCase() === repository.toLowerCase());
	return {
		registered: options.registered,
		/**
		 * Runs `action` with `repository`'s checkout to itself: no clone or fetch of it, nor another
		 * run's preparation in it, goes on meanwhile, as git takes some of its locks (a shallow
		 * clone's, or a ref's) for one command at a time.
		 */
		serially<T>(repository: string, action: () => Promise<T>): Promise<T> {
			let key = registeredAs(repository);
			return locked(
				key ? options.registered[key]! : clonePath(options.directory, repository),
				action,
			);
		},
		/**
		 * The checkout for work in `repository`; `token` gives Chopin's GitHub token for it, asked
		 * for here only when there is no registered checkout, and rejecting when Chopin gave none.
		 */
		async resolve(
			repository: string,
			token?: () => Promise<GitHubToken>,
		): Promise<Resolved> {
			let key = registeredAs(repository);
			if (key) return { root: options.registered[key]!, env: {} };
			checkedRepository(repository);
			let path = clonePath(options.directory, repository);
			// A burst of new documents asks at once: one fetch serves them all, each with its own token.
			let joined = underway.get(path);
			if (joined) {
				let github = await token?.();
				if (!github) throw new Error(noCheckout(repository));
				return { root: await joined, env: gitCredentials(github.file, repository) };
			}
			let flight: { root?: Promise<string> } = {};
			let work = locked(path, async () => {
				try {
					return await fetched();
				} finally {
					// Gone before its callers hear of it: work that arrives after it fetches anew.
					if (underway.get(path) === flight.root) underway.delete(path);
				}
			});
			flight.root = work.then(value => value.root);
			flight.root.catch(() => {});
			underway.set(path, flight.root);
			return work;
			async function fetched() {
				let github = await token?.();
				if (!github) throw new Error(noCheckout(repository));
				let env = gitCredentials(github.file, repository);
				let run = (args: string[], cwd?: string) => gitFor(repository, env, args, cwd);
				if (existsSync(join(path, ".git"))) {
					// Runs of this clone's worktrees ran agents that could write its git directory.
					removePlantedRedirects(path);
					await run(["fetch", "--quiet", "--prune", "origin"], path);
				} else {
					await mkdir(dirname(path), { recursive: true, mode: 0o700 });
					// Cloned beside where it goes, then moved there, so a clone cut short is never used.
					let temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
					try {
						await run(["clone", "--quiet", "--", githubUrl(repository), temporary]);
						await rm(path, { recursive: true, force: true });
						await rename(temporary, path);
					} finally {
						await rm(temporary, { recursive: true, force: true });
					}
				}
				return { root: await realpath(path), env };
			}
		},
		/**
		 * The checkout for a guest launch in `repository` (see `guests.ts`): a clone of its own at
		 * `path`, made with the launch's own GitHub token, `token`, never a registered checkout or a
		 * clone in `<base>/repos`, which hold what the machine's owner and other launches fetched.
		 * Its files are checked out only where its launch reads them (`files`, a Planner's checkout);
		 * a run's microVM clones from the git directory alone. The launch removes it when it ends.
		 */
		async guest(
			repository: string,
			token: () => Promise<GitHubToken>,
			path: string,
			files = false,
		): Promise<Resolved> {
			checkedRepository(repository);
			let env = gitCredentials((await token()).file, repository);
			await rm(path, { recursive: true, force: true });
			await mkdir(dirname(path), { recursive: true, mode: 0o700 });
			// None of the machine owner's git configuration, which could name their credentials or a
			// filter of theirs to run: only the launch's own token, through the environment.
			await gitFor(
				repository,
				env,
				[
					"clone",
					"--quiet",
					...files ? [] : ["--no-checkout"],
					"--",
					githubUrl(repository),
					path,
				],
				undefined,
				true,
			);
			return { root: await realpath(path), env };
		},
	};
}

export type Checkouts = ReturnType<typeof checkouts>;
