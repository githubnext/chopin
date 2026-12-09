import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	classifyConnectorError,
	errorCode,
	GITHUB_REFUSALS,
	type GitHubAccount,
	type GitHubGrantRequest,
	machineGitHubToken,
} from "./machine";
import { GIT_RELAY_KEY_HEADER } from "./git-relay";
import { renewalDelay, retryDelay } from "./reconnect";
import { githubExpired, githubRefusal, githubWithdrawn, type Told } from "./told-chopin";
import { background, later, removeQuietly } from "./background";

/** Chopin hands out a token with at least 30 minutes left; this one is replaced 25 before. */
export const RENEW_BEFORE_MS = 25 * 60_000;
/**
 * How soon a renewal that failed is tried again, until the token expires, and the soonest one is
 * asked after a renewal was answered.
 */
const RETRY_MS = 60_000;
/** The longest a run waits between renewals that keep failing for a reason that may pass. */
const RETRY_MAX_MS = 5 * 60_000;

/**
 * Why a launch got no GitHub token from Chopin, said so the person knows which repository and what
 * fixes it. Nothing starts after one: the machine never falls back to its own GitHub login.
 */
export class GitHubRefused extends Error {
	constructor(readonly code: string, readonly repository: string) {
		super(githubRefusal(code, repository));
		this.name = "GitHubRefused";
	}
}

/** Why a token can't be had any more, as the reason `expired` aborts with. */
export class GitHubLapsed extends Error {
	constructor(readonly told: Told) {
		super(told);
		this.name = "GitHubLapsed";
	}
}

export type GitHubToken = {
	/** The token as first handed out, and when it expires (ms). */
	token: string;
	expiresAt: number;
	/** The 0600 file that always holds the current token and a newline. */
	file: string;
	/** gh's configuration folder for the launch, whose `hosts.yml` holds the current token. */
	config: string;
	/** The account commits are made as: Chopin's GitHub App. */
	identity: GitHubAccount;
	/** The person the work is for, when Chopin names one. */
	starter?: GitHubAccount;
	/**
	 * Aborted once the token can't be had any more, with a `GitHubLapsed`: `githubExpired` when it
	 * lapsed without a renewal, or, for a token that keeps trying, only when Chopin refused a renewal
	 * for good, with the refusal's words.
	 */
	expired: AbortSignal;
	/** Every token handed out so far, to mask wherever they might be printed. */
	secrets(): string[];
	/**
	 * Stops renewing and deletes the file and gh's configuration; called again, it does nothing. With
	 * `revoke`, every token handed out that hasn't expired, and one a renewal on its way brings back
	 * within `REVOKE_MS` after, which nothing waits for, is revoked meanwhile; without, a renewal on
	 * its way is aborted at once.
	 */
	stop(): Promise<void>;
};

/** GitHub's API, where an installation token is revoked with itself. */
const GITHUB_API = "https://api.github.com";
/** How long GitHub may take to answer one revocation. */
const REVOKE_MS = 10_000;

/**
 * Revokes Chopin's GitHub App installation token at GitHub, with the token itself, so it reaches
 * nothing from now on. One GitHub refuses as unknown or expired (401) reaches nothing already. Any
 * other answer, or none, rejects, to be tried again. A redirect rejects too, never followed: only
 * GitHub's own answer to the token says it ended.
 */
export async function revokeGitHubToken(token: string, signal?: AbortSignal) {
	let answer = await fetch(`${GITHUB_API}/installation/token`, {
		method: "DELETE",
		redirect: "error",
		headers: {
			accept: "application/vnd.github+json",
			authorization: `Bearer ${token}`,
			"x-github-api-version": "2022-11-28",
		},
		...(signal ? { signal } : {}),
	});
	await answer.body?.cancel();
	if (answer.status !== 204 && answer.status !== 401) {
		throw new Error(`GitHub answered ${answer.status} to revoking a token.`);
	}
}

/** A YAML double-quoted scalar, as JSON writes a string. */
let yaml = (text: string) => JSON.stringify(text);

/**
 * gh's configuration for one account: `hosts.yml` in the layout gh 2.40 and later reads (its
 * `users` map, and the active user's token beside it), and `config.yml` saying that layout is
 * already in use, so gh never migrates it or looks in a keyring.
 */
function ghHosts(token: string, login: string) {
	return [
		"github.com:",
		"    users:",
		`        ${yaml(login)}:`,
		`            oauth_token: ${yaml(token)}`,
		"    git_protocol: https",
		`    oauth_token: ${yaml(token)}`,
		`    user: ${yaml(login)}`,
		"",
	].join("\n");
}
const GH_CONFIG = ['version: "1"', "git_protocol: https", "prompt: disabled", ""].join("\n");

/**
 * Chopin's GitHub token for one Planner command or run, asked for with what it is for: written to
 * `github` in `folder` (mode 0600) and to gh's configuration in `gh/`, and replaced in both
 * `renewBeforeMs` before it expires for as long as it lasts. A refusal rejects with
 * `GitHubRefused`; any other failure rejects as it came. Once a token expires without a renewal,
 * both are removed and `expired` aborts, so what used it stops instead of failing on its own.
 *
 * With `keepTrying`, as a build's run asks, a renewal that fails for a reason that may pass (Chopin
 * or GitHub out of reach, a restart) never ends what uses the token, however long it lasts: the
 * expired token is removed, so nothing pushes with it, and the renewal is tried again more slowly
 * each time until a new token is written. Only a refusal Chopin gives for good, or this machine
 * being revoked, aborts `expired`.
 *
 * With `revoke`, as a run's token is, `stop` revokes at GitHub every token handed out that hasn't
 * expired, so none outlives the run there; one that can't be revoked for now is tried again until
 * it expires. Renewing never revokes the token it replaced, which a push may still be using.
 */
export type MemoryGitHubToken = {
	/** The current full token and its expiry while valid and live; undefined once stopped or expired. */
	current(): { token: string; expiresAt: number } | undefined;
	/** The account commits are made as: Chopin's GitHub App. */
	identity: GitHubAccount;
	/** The person the work is for, when Chopin names one. */
	starter?: GitHubAccount;
	/** Aborted once the token can no longer be renewed (refusal or expiry without keepTrying). */
	expired: AbortSignal;
	/** Every token handed out so far, to mask wherever they might be printed. */
	secrets(): string[];
	/** Synchronously clears memory, cancels timers, and starts token revocation without awaiting. */
	revokeNow(): void;
	/** Stops renewing, clears the token from memory, and revokes unexpired tokens when configured. */
	stop(): Promise<void>;
};

/**
 * Keeps a launch's full GitHub App token in connector process memory only, never writing it to any
 * file. Used by the launch relay for declaring launches while the launch's own files and
 * environment hold only the narrowed token.
 */
export async function memoryGitHubToken(
	options: Omit<GitHubGrantRequest, "uses"> & {
		url: string;
		machine: string;
		renewBeforeMs?: number;
		keepTrying?: boolean;
		retryMs?: number;
		floorMs?: number;
		revoke?: (token: string, signal: AbortSignal) => Promise<void>;
	},
): Promise<MemoryGitHubToken> {
	let { repository } = options;
	let request: GitHubGrantRequest = {
		repository,
		purpose: options.purpose,
		...(options.run ? { run: options.run } : {}),
		...(options.document ? { document: options.document } : {}),
	};
	let asking = new AbortController();
	let ask = async () => {
		try {
			return await machineGitHubToken(options.url, options.machine, request, asking.signal);
		} catch (error) {
			let code = errorCode(error);
			if (code && GITHUB_REFUSALS.has(code)) throw new GitHubRefused(code, repository);
			throw error;
		}
	};
	let first = await ask();
	let active: { token: string; expiresAt: number } | undefined = {
		token: first.token,
		expiresAt: first.expiresAt,
	};
	let seen = [first.token];
	let handed = [{ token: first.token, expiresAt: first.expiresAt }];
	let lapsed = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	let expiry: ReturnType<typeof setTimeout> | undefined;
	let generation = 1;
	let stopped = false;
	let failures = 0;
	let retryMs = options.retryMs ?? RETRY_MS;
	let revoking = async (token: string, expiresAt: number) => {
		let revoke = options.revoke;
		if (!revoke) return;
		for (let attempt = 0; Date.now() < expiresAt; attempt++) {
			try {
				return await revoke(token, AbortSignal.timeout(REVOKE_MS));
			} catch {
				let wait = Math.min(
					retryDelay(Math.min(retryMs * 2 ** attempt, RETRY_MAX_MS)),
					expiresAt - Date.now(),
				);
				await new Promise<void>(resolve =>
					later("revoke a GitHub token again", Math.max(wait, 0), () => resolve()).unref?.()
				);
			}
		}
	};
	let watch = (expiresAt: number) => {
		if (!options.keepTrying || stopped) return;
		clearTimeout(expiry);
		let which = generation;
		expiry = later(
			"clear an expired relay GitHub token",
			Math.min(Math.max(expiresAt - Date.now(), 0), 2 ** 31 - 1),
			() => {
				if (!stopped && generation === which) active = undefined;
			},
		);
		expiry.unref?.();
	};
	let schedule = (expiresAt: number, delay?: number, floor = 0) => {
		if (stopped) return;
		let left = expiresAt - Date.now();
		let wait = delay
			?? renewalDelay(left - Math.min(options.renewBeforeMs ?? RENEW_BEFORE_MS, left / 2), floor);
		timer = later(
			"renew a relay GitHub token",
			Math.min(Math.max(wait, 0), 2 ** 31 - 1),
			() => renew(expiresAt),
		);
		timer.unref?.();
	};
	let renew = async (expiresAt: number) => {
		try {
			let next = await ask();
			if (stopped) {
				background("revoke a GitHub token", revoking(next.token, next.expiresAt));
				return;
			}
			failures = 0;
			seen.push(next.token);
			handed.push({ token: next.token, expiresAt: next.expiresAt });
			generation++;
			active = { token: next.token, expiresAt: next.expiresAt };
			watch(next.expiresAt);
			schedule(next.expiresAt, undefined, options.floorMs ?? retryMs);
		} catch (error) {
			if (stopped) return;
			let final = error instanceof GitHubRefused || classifyConnectorError(error) === "revoked";
			if (options.keepTrying && !final) {
				if (Date.now() >= expiresAt) active = undefined;
				let wait = retryDelay(Math.min(retryMs * 2 ** failures++, RETRY_MAX_MS));
				schedule(expiresAt, Date.now() < expiresAt ? Math.min(wait, expiresAt - Date.now()) : wait);
				return;
			}
			if (final || Date.now() >= expiresAt) {
				active = undefined;
				lapsed.abort(
					new GitHubLapsed(
						options.keepTrying
							? githubWithdrawn(repository, error instanceof GitHubRefused ? error.code : "revoked")
							: githubExpired(repository),
					),
				);
			} else schedule(expiresAt, Math.min(retryMs, expiresAt - Date.now()));
		}
	};
	watch(first.expiresAt);
	schedule(first.expiresAt);
	let stopNow = () => {
		if (stopped) return;
		stopped = true;
		active = undefined;
		clearTimeout(timer);
		clearTimeout(expiry);
		if (options.revoke) {
			later("stop asking for a relay GitHub token", REVOKE_MS, () => asking.abort()).unref?.();
		} else asking.abort();
		for (let { token, expiresAt } of handed) {
			if (Date.now() < expiresAt) background("revoke a GitHub token", revoking(token, expiresAt));
		}
	};
	return {
		current: () => stopped ? undefined : active,
		identity: first.identity,
		...(first.starter ? { starter: first.starter } : {}),
		expired: lapsed.signal,
		secrets: () => [...seen],
		revokeNow: stopNow,
		async stop() {
			stopNow();
		},
	};
}

export async function githubToken(
	options: GitHubGrantRequest & {
		url: string;
		machine: string;
		folder: string;
		renewBeforeMs?: number;
		keepTrying?: boolean;
		retryMs?: number;
		/** The soonest a token is asked for after a renewal was answered; `retryMs` by default. */
		floorMs?: number;
		revoke?: (token: string, signal: AbortSignal) => Promise<void>;
	},
): Promise<GitHubToken> {
	let { folder, repository } = options;
	let request: GitHubGrantRequest = {
		repository,
		purpose: options.purpose,
		...(options.run ? { run: options.run } : {}),
		...(options.document ? { document: options.document } : {}),
		...(options.uses?.length ? { uses: [...options.uses] } : {}),
	};
	/**
	 * Aborted `REVOKE_MS` after `stop`: a renewal on its way when the run ends may already have had
	 * Chopin mint a token, so its answer is waited for that long and the token in it revoked. Without
	 * `revoke`, aborted at once.
	 */
	let asking = new AbortController();
	let ask = async () => {
		try {
			return await machineGitHubToken(options.url, options.machine, request, asking.signal);
		} catch (error) {
			let code = errorCode(error);
			if (code && GITHUB_REFUSALS.has(code)) throw new GitHubRefused(code, repository);
			throw error;
		}
	};
	let first = await ask();
	let file = join(folder, "github");
	let config = join(folder, "gh");
	let seen = [first.token];
	/** Every token handed out and when it expires, to revoke those still valid once it stops. */
	let handed = [{ token: first.token, expiresAt: first.expiresAt }];
	let put = async (path: string, text: string) => {
		let temporary = `${path}.${process.pid}.tmp`;
		await writeFile(temporary, text, { mode: 0o600 });
		await rename(temporary, path);
	};
	/**
	 * Writes and removals of the token go one at a time, each numbered: a removal asked for an
	 * earlier token never takes away one written since.
	 */
	let writing: Promise<void> = Promise.resolve();
	let written = 0;
	let serially = (action: () => Promise<void>) => writing = writing.then(action, action);
	/** Writes the token to gh's configuration, then to the file, which once renewed says both are. */
	let save = (token: string) =>
		serially(async () => {
			await put(join(config, "hosts.yml"), ghHosts(token, first.identity.login));
			await put(file, `${token}\n`);
			written++;
		});
	/**
	 * Removes the token where git and gh read it, keeping gh's configuration for the next one, while
	 * the token there is still the `which`th written.
	 */
	let forget = (which: number) =>
		serially(async () => {
			if (written !== which) return;
			await removeQuietly(file);
			await removeQuietly(join(config, "hosts.yml"));
		});
	await mkdir(config, { recursive: true, mode: 0o700 });
	await put(join(config, "config.yml"), GH_CONFIG);
	await save(first.token);
	let lapsed = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	/** For a token that keeps trying: takes it away the moment it expires without a renewal. */
	let expiry: ReturnType<typeof setTimeout> | undefined;
	let watch = (expiresAt: number) => {
		if (!options.keepTrying || stopped) return;
		clearTimeout(expiry);
		let which = written;
		expiry = later(
			"remove an expired GitHub token",
			Math.min(Math.max(expiresAt - Date.now(), 0), 2 ** 31 - 1),
			() => stopped ? undefined : forget(which),
		);
		expiry.unref?.();
	};
	let stopped = false;
	let failures = 0;
	let retryMs = options.retryMs ?? RETRY_MS;
	/** Revokes `token` at GitHub, tried again until it expires; nothing waits for it. */
	let revoking = async (token: string, expiresAt: number) => {
		let revoke = options.revoke;
		if (!revoke) return;
		for (let attempt = 0; Date.now() < expiresAt; attempt++) {
			try {
				return await revoke(token, AbortSignal.timeout(REVOKE_MS));
			} catch {
				let wait = Math.min(
					retryDelay(Math.min(retryMs * 2 ** attempt, RETRY_MAX_MS)),
					expiresAt - Date.now(),
				);
				await new Promise<void>(resolve =>
					later("revoke a GitHub token again", Math.max(wait, 0), () => resolve()).unref?.()
				);
			}
		}
	};
	let remove = () =>
		serially(async () => {
			await removeQuietly(file);
			await removeQuietly(config, true);
		});
	/**
	 * Renews the token `renewBeforeMs` before it expires, or halfway through its life when that is
	 * shorter, and no sooner than `floor`; a retry waits `delay`.
	 */
	let schedule = (expiresAt: number, delay?: number, floor = 0) => {
		if (stopped) return;
		let left = expiresAt - Date.now();
		let wait = delay
			?? renewalDelay(left - Math.min(options.renewBeforeMs ?? RENEW_BEFORE_MS, left / 2), floor);
		timer = later(
			"renew a GitHub token",
			Math.min(Math.max(wait, 0), 2 ** 31 - 1),
			() => renew(expiresAt),
		);
		timer.unref?.();
	};
	let renew = async (expiresAt: number) => {
		try {
			let next = await ask();
			if (stopped) {
				background("revoke a GitHub token", revoking(next.token, next.expiresAt));
				return;
			}
			failures = 0;
			seen.push(next.token);
			handed.push({ token: next.token, expiresAt: next.expiresAt });
			// The token it replaces stays watched until this one is in its place.
			await save(next.token);
			watch(next.expiresAt);
			schedule(next.expiresAt, undefined, options.floorMs ?? retryMs);
		} catch (error) {
			if (stopped) return;
			let final = error instanceof GitHubRefused || classifyConnectorError(error) === "revoked";
			if (options.keepTrying && !final) {
				// Nothing pushes with a token past its expiry, and the run goes on: the next renewal
				// writes a token again.
				if (Date.now() >= expiresAt) await forget(written);
				let wait = retryDelay(Math.min(retryMs * 2 ** failures++, RETRY_MAX_MS));
				schedule(expiresAt, Date.now() < expiresAt ? Math.min(wait, expiresAt - Date.now()) : wait);
				return;
			}
			// A refusal is final, and once the token has expired a stale one would only fail: what
			// used it is stopped rather than left to fail on its own.
			if (final || Date.now() >= expiresAt) {
				await remove();
				lapsed.abort(
					new GitHubLapsed(
						options.keepTrying
							? githubWithdrawn(repository, error instanceof GitHubRefused ? error.code : "revoked")
							: githubExpired(repository),
					),
				);
			} else schedule(expiresAt, Math.min(retryMs, expiresAt - Date.now()));
		}
	};
	watch(first.expiresAt);
	schedule(first.expiresAt);
	return {
		token: first.token,
		expiresAt: first.expiresAt,
		file,
		config,
		identity: first.identity,
		...(first.starter ? { starter: first.starter } : {}),
		expired: lapsed.signal,
		secrets: () => [...seen],
		async stop() {
			// Stopped more than once, as a run's end and its error both may: only the first does.
			if (stopped) return;
			stopped = true;
			clearTimeout(timer);
			clearTimeout(expiry);
			// A renewal answered from now on revokes its token rather than writing it, and one that
			// already wrote it has its write queued before the removal; nothing here waits for it.
			// Without `revoke` (a Planner's), its answer would only be dropped: it is asked no more.
			if (options.revoke) {
				later("stop asking for a GitHub token", REVOKE_MS, () => asking.abort()).unref?.();
			} else asking.abort();
			await remove();
			for (let { token, expiresAt } of handed) {
				if (Date.now() < expiresAt) background("revoke a GitHub token", revoking(token, expiresAt));
			}
		},
	};
}

/**
 * What a launch inherits that would reach GitHub or an SSH key as someone other than Chopin's App:
 * gh's own variables and tokens, git's askpass, SSH agent and command, and any Git configuration
 * through the environment. Removed from the connector's environment and the `--env` values before
 * a launch is given its own (see `githubEnvironment`).
 */
export function inheritsGitHub(name: string) {
	let key = name.toUpperCase();
	return key.startsWith("GH_") || key.startsWith("GIT_SSH") || key.startsWith("GIT_CONFIG_")
		|| [
			"GITHUB_TOKEN",
			"GITHUB_ENTERPRISE_TOKEN",
			"GIT_ASKPASS",
			"SSH_ASKPASS",
			"SSH_AUTH_SOCK",
			"GIT_CONFIG",
			"GIT_AUTHOR_NAME",
			"GIT_AUTHOR_EMAIL",
			"GIT_COMMITTER_NAME",
			"GIT_COMMITTER_EMAIL",
			"CHOPIN_GITHUB_TOKEN",
			"CHOPIN_GITHUB_TOKEN_FILE",
			"CHOPIN_GITHUB_TOKEN_EXPIRES_AT",
			"CHOPIN_GITHUB_TOOLS",
		].includes(key);
}

/** `env` without what `inheritsGitHub` names. */
export function withoutGitHub<T extends string | undefined>(
	env: Record<string, T>,
): Record<string, T> {
	return Object.fromEntries(Object.entries(env).filter(([name]) => !inheritsGitHub(name)));
}

/**
 * Everything a launch gets to reach GitHub with Chopin's token, and nothing of the machine's:
 *
 * - **gh** reads `GH_CONFIG_DIR`, the launch's own configuration, rewritten with each renewed
 *   token, never the person's `~/.config/gh`. No `GH_TOKEN` or `GITHUB_TOKEN` is set: either would
 *   win over the configuration and go stale at the first renewal.
 * - **git** has one credential helper for github.com, which reads the token file, and the
 *   repository's SSH URLs map to https (`gitCredentials`); `GIT_SSH_COMMAND` is `false`, so no SSH
 *   key or agent is ever used.
 * - **Commits** are made as Chopin's App (`GIT_AUTHOR_*`, `GIT_COMMITTER_*`), never as whoever the
 *   machine's Git configuration names (`user.useConfigOnly`), and are not signed with the machine's
 *   keys (`commit.gpgsign`, `tag.gpgsign`).
 * - **The person it is for**, when Chopin names one, in `CHOPIN_STARTER_LOGIN`, `_NAME` and
 *   `_EMAIL`, for a pull request's "Requested by" and a commit's `Co-authored-by`.
 * - `CHOPIN_GITHUB_TOKEN_FILE` names the token file, for a backend's own use of the token.
 *
 * It goes on top of an environment `withoutGitHub` cleared.
 */
export function githubEnvironment(
	github: GitHubToken,
	repository?: string,
	options?: GitRelayReach,
): Record<string, string> {
	return {
		...githubPaths(github.file, github.config, repository, options),
		...githubIdentity(github),
	};
}

/**
 * Environment for a launch that declared `github-tools` with proxy-backed pushes against a server
 * that advertises `githubTools`: sets `CHOPIN_GITHUB_TOOLS=1`, commit identity, and git relay URL
 * rewrite rules while withholding every GitHub App token, token file, and `gh` configuration.
 */
export function githubToolsEnvironment(
	identity: Pick<GitHubToken, "identity" | "starter">,
	repository: string,
	gitRelayBaseUrl: string,
	gitRelayKey?: string,
): Record<string, string> {
	let common: Array<[string, string]> = [
		["user.useConfigOnly", "true"],
		["commit.gpgsign", "false"],
		["tag.gpgsign", "false"],
	];
	return {
		CHOPIN_GITHUB_TOOLS: "1",
		GH_PROMPT_DISABLED: "1",
		GIT_TERMINAL_PROMPT: "0",
		GIT_SSH_COMMAND: "false",
		...gitRelayCredentials(gitRelayBaseUrl, repository, common, gitRelayKey),
		...githubIdentity(identity),
	};
}

/**
 * The part of `githubEnvironment` that doesn't depend on the token or whose it is: where gh's
 * configuration and the token file will be, git's credential helper reading that file (or the launch
 * git relay rules without a github.com helper when `gitRelayBaseUrl` is given), and the
 * repository's URL rules.
 */
export function githubPaths(
	file: string,
	config: string,
	repository?: string,
	options?: GitRelayReach,
): Record<string, string> {
	let common: Array<[string, string]> = [
		["user.useConfigOnly", "true"],
		["commit.gpgsign", "false"],
		["tag.gpgsign", "false"],
	];
	let gitEnv = options?.gitRelayBaseUrl && repository
		? gitRelayCredentials(options.gitRelayBaseUrl, repository, common, options.gitRelayKey)
		: gitCredentials(file, repository, common);
	return {
		GH_CONFIG_DIR: config,
		GH_PROMPT_DISABLED: "1",
		GIT_TERMINAL_PROMPT: "0",
		GIT_SSH_COMMAND: "false",
		CHOPIN_GITHUB_TOKEN_FILE: file,
		...gitEnv,
	};
}

/** Who a launch's commits are made as, and the person its work is for (see `githubEnvironment`). */
export function githubIdentity(github: Pick<GitHubToken, "identity" | "starter">) {
	let { identity, starter } = github;
	return {
		GIT_AUTHOR_NAME: identity.name,
		GIT_AUTHOR_EMAIL: identity.email,
		GIT_COMMITTER_NAME: identity.name,
		GIT_COMMITTER_EMAIL: identity.email,
		...(starter
			? {
				CHOPIN_STARTER_LOGIN: starter.login,
				CHOPIN_STARTER_NAME: starter.name,
				CHOPIN_STARTER_EMAIL: starter.email,
			}
			: {}),
	};
}

const REPOSITORY = /^[\w.-]+\/[\w.-]+$/;
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

/**
 * The Git configuration that keeps `repository`'s github.com URLs on https, where the machine's
 * token applies, whatever the person's own Git configuration says. A `url.<base>.insteadOf` rule
 * rewrites the longest prefix that matches, and the first of two equally long ones wins, which is
 * the person's. So the rule here maps the repository's own URL to itself, for fetches and pushes:
 * it is longer than any rule for `https://github.com/` or for the owner, which is what people
 * write. The SSH forms of the URL map to https, so a checkout whose origin is `git@github.com:…`
 * reaches GitHub with the token too, and a service has no SSH agent. Its spelling and its
 * lowercase are both covered, as prefixes match by case. Other repositories are left as they are.
 */
export function githubUrlRules(repository: string): Array<[string, string]> {
	if (!REPOSITORY.test(repository)) return [];
	let rules: Array<[string, string]> = [];
	let spellings = [...new Set([repository, repository.toLowerCase()])];
	for (let spelling of spellings) {
		let https = `https://github.com/${spelling}`;
		rules.push([`url.${https}.insteadOf`, https], [`url.${https}.pushInsteadOf`, https]);
		for (let ssh of [`git@github.com:${spelling}`, `ssh://git@github.com/${spelling}`]) {
			rules.push([`url.${https}.insteadOf`, ssh], [`url.${https}.pushInsteadOf`, ssh]);
		}
	}
	return rules;
}

export function githubRelayUrlRules(
	repository: string,
	relayBaseUrl: string,
): Array<[string, string]> {
	if (!REPOSITORY.test(repository)) return [];
	let base = relayBaseUrl.replace(/\/$/, "");
	let rules: Array<[string, string]> = [];
	let spellings = [...new Set([repository, repository.toLowerCase()])];
	for (let spelling of spellings) {
		let target = `${base}/${spelling}`;
		let https = `https://github.com/${spelling}`;
		rules.push([`url.${target}.insteadOf`, https], [`url.${target}.pushInsteadOf`, https]);
		for (let ssh of [`git@github.com:${spelling}`, `ssh://git@github.com/${spelling}`]) {
			rules.push([`url.${target}.insteadOf`, ssh], [`url.${target}.pushInsteadOf`, ssh]);
		}
	}
	return rules;
}

/**
 * Where a launch's git reaches its git relay: `gitRelayBaseUrl`, with the launch's key in its path, or, with
 * `gitRelayKey`, the relay's keyless base URL, git sending the key in a header to that URL alone.
 */
export type GitRelayReach = { gitRelayBaseUrl?: string; gitRelayKey?: string };

/**
 * Git configuration, through the environment, that sends `repository`'s github.com URLs to the git relay at
 * `relayBaseUrl`, with no github.com credential helper. Given `key`, `relayBaseUrl` names no key: git sends the key
 * in `GIT_RELAY_KEY_HEADER` to URLs under `relayBaseUrl` alone and follows no redirect from there, so the key is in
 * no URL, where git would put it on its remote helper's command line, and reaches no other host: a relay on loopback
 * straight, through no proxy.
 */
export function gitRelayCredentials(
	relayBaseUrl: string,
	repository: string,
	more: Array<[string, string]> = [],
	key?: string,
): Record<string, string> {
	let scope = `http.${relayBaseUrl.replace(/\/$/, "")}/`;
	let entries: Array<[string, string]> = [
		["credential.https://github.com.helper", ""],
		...githubRelayUrlRules(repository, relayBaseUrl),
		...key
			? [
				[`${scope}.extraHeader`, `${GIT_RELAY_KEY_HEADER}: ${key}`],
				[`${scope}.followRedirects`, "false"],
				// A relay on loopback is reached straight, never through a proxy the environment names; a sandbox's
				// relay keeps the proxy its sandbox sets.
				...LOOPBACK.has(new URL(relayBaseUrl).hostname) ? [[`${scope}.proxy`, ""]] : [],
			] as Array<[string, string]>
			: [],
		...more,
	];
	let env: Record<string, string> = {
		GIT_CONFIG_COUNT: String(entries.length),
	};
	entries.forEach(([key, value], index) => {
		env[`GIT_CONFIG_KEY_${index}`] = key;
		env[`GIT_CONFIG_VALUE_${index}`] = value;
	});
	return env;
}

/**
 * Git configuration, through the environment, whose only credential helper for github.com reads
 * the token in `file`, so a renewed token is used as soon as it is written and the token itself is
 * never on a command line or in a repository's configuration. The helper names the file by
 * `CHOPIN_GITHUB_TOKEN_FILE`, set here too: a launch's environment gives that the path its sandbox
 * has the file at, which on Windows is not the host's. With `repository`, its URLs also stay on
 * https whatever `url.<base>.insteadOf` the person has (see `githubUrlRules`). The rest of the
 * person's Git configuration applies as it is.
 */
export function gitCredentials(
	file: string,
	repository?: string,
	more: Array<[string, string]> = [],
): Record<string, string> {
	let entries: Array<[string, string]> = [
		["credential.https://github.com.helper", ""],
		[
			"credential.https://github.com.helper",
			'!f() { test "$1" = get || exit 0; echo username=x-access-token; printf password=; cat "$CHOPIN_GITHUB_TOKEN_FILE"; }; f',
		],
		...repository ? githubUrlRules(repository) : [],
		...more,
	];
	let env: Record<string, string> = {
		CHOPIN_GITHUB_TOKEN_FILE: file,
		GIT_CONFIG_COUNT: String(entries.length),
	};
	entries.forEach(([key, value], index) => {
		env[`GIT_CONFIG_KEY_${index}`] = key;
		env[`GIT_CONFIG_VALUE_${index}`] = value;
	});
	return env;
}
