/**
 * The one part of Chopin that mints installation tokens for launches. It mints each for exactly one
 * repository, named by the node ID Chopin recorded and asked of GitHub by its number, never by a
 * name a launch or a machine gives; and with no more than what that kind of launch may hold. Every
 * other part of Chopin mints tokens that only read, for itself (`GitHubApp.token`).
 *
 * Whoever asks must have decided, at that call, that the launch is live, and done any check of the
 * person it acts for (such as whether they may push): the git proxy's and the hosted tools' check of
 * a presented launch token, or a paired machine's checks of its run or Planner. The signer checks
 * neither, and a token it shares between mcp launches is keyed by repository and permissions alone,
 * never by person.
 */

import { GitHubError } from "./client";
import { TwoClockMoment } from "../two-clocks";

import type { AppInstallation, AppPermissions, GitHubApp, InstallationToken } from "./app";

/** Which kind of launch a token is for, which sets the most it may hold (`CEILINGS`). */
export type LaunchKind = "git" | "mcp" | "machine";

/** A repository as Chopin recorded it: GitHub's node ID, and its owner and name for GitHub's calls. */
export type SignerRepository = { id: string; owner: string; name: string };

/**
 * The most each kind of launch's token may hold. `workflows` only where whoever runs Chopin allowed
 * workflow edits for that repository (GITHUB_APP_WORKFLOW_REPOSITORIES).
 *
 * - `git`: what the git proxy fetches and pushes with.
 * - `mcp`: what the hosted pull request tools use: they open and update pull requests, read code,
 *   and read a pull request's workflow runs, check runs and statuses.
 * - `machine`: what a paired machine is handed for its build, investigation or Planner, until the
 *   hosted tools take its place: it pushes, opens pull requests and reads its CI.
 */
export const CEILINGS: Readonly<Record<LaunchKind, Readonly<Record<string, "read" | "write">>>> = {
	git: { contents: "write", metadata: "read", workflows: "write" },
	mcp: {
		pull_requests: "write",
		contents: "read",
		metadata: "read",
		actions: "read",
		checks: "read",
		statuses: "read",
	},
	machine: {
		contents: "write",
		pull_requests: "write",
		metadata: "read",
		actions: "read",
		checks: "read",
		statuses: "read",
		workflows: "write",
	},
};

/** The most a `kind` of launch's token may hold in a repository, given its workflow edits. */
export function ceiling(
	kind: LaunchKind,
	workflowEdits: boolean,
): Readonly<Record<string, "read" | "write">> {
	if (workflowEdits) return CEILINGS[kind];
	return Object.fromEntries(
		Object.entries(CEILINGS[kind]).filter(([name]) => name !== "workflows"),
	);
}

/** Whether every permission asked is in `limit`, read or write, at or below its level there. */
export function within(
	permissions: AppPermissions,
	limit: Readonly<Record<string, "read" | "write">>,
): boolean {
	return Object.entries(permissions).every(([name, level]) =>
		level === "read"
			? limit[name] === "read" || limit[name] === "write"
			: level === "write" && limit[name] === "write"
	);
}

export type SignerRefusalReason =
	| "permissions-refused"
	| "app-not-installed"
	| "repository-not-found";

/** The signer won't mint: what was asked is more than the launch may hold, or GitHub can't serve it. */
export class SignerRefusal extends Error {
	constructor(readonly reason: SignerRefusalReason, message: string) {
		super(message);
		this.name = "SignerRefusal";
	}
}

/** What the signer asks GitHub, through the App. */
export type SignerApp = Pick<
	GitHubApp,
	"installation" | "repositoryNumber" | "repositoryCanonicalName" | "writeToken"
>;

/**
 * A token a launch kind shares is reused until this long before it expires, counted from before it
 * was asked for by both the wall clock and this process's monotonic clock, so neither a wall clock
 * set back nor a suspend hands out one GitHub no longer takes.
 */
const FRESH_MS = 5 * 60_000;

/**
 * A token shared among launches: when it was asked for, on both clocks, and how long after that it
 * is shared, once GitHub has answered.
 */
type HeldToken = { asked: TwoClockMoment; lasts: number; token: Promise<InstallationToken> };

function canonical(permissions: AppPermissions): string {
	return JSON.stringify(Object.entries(permissions).sort(([a], [b]) => (a < b ? -1 : 1)));
}

export class AppSigner {
	readonly #app: SignerApp;
	readonly #workflowEdits: (repository: string) => boolean;
	readonly #clock: () => number;
	readonly #monotonic: () => number;
	/** GitHub's number for each repository node ID, which never changes once found. */
	readonly #numbers = new Map<string, Promise<number>>();
	/**
	 * Tokens the hosted tools keep on Chopin's side (mcp launches), by repository and permissions,
	 * asked once however many ask at once. A git launch's token is never shared: the git proxy keeps
	 * its own for each person and revokes one whose launch ended, and a token GitHub stopped taking is
	 * asked for anew. Nor is one a machine is handed: its launch's end revokes it.
	 */
	readonly #held = new Map<string, HeldToken>();

	constructor(deps: {
		app: SignerApp;
		/** Whether `owner/name` (lowercase) may have its workflow files changed by a launch. */
		workflowEdits: (repository: string) => boolean;
		/** The wall clock, which GitHub's expiry is reckoned against; `Date.now` unless given. */
		clock?: () => number;
		/** This process's monotonic clock, in milliseconds; `performance.now()` unless given. */
		monotonic?: () => number;
	}) {
		this.#app = deps.app;
		this.#workflowEdits = deps.workflowEdits;
		this.#clock = deps.clock ?? Date.now;
		this.#monotonic = deps.monotonic ?? (() => performance.now());
	}

	/**
	 * A token for `launch`, a launch its caller found live at this call, with exactly `permissions`.
	 * Refused (`SignerRefusal`) where `permissions` is more than its kind may hold in its repository,
	 * where the App isn't installed there, or where GitHub's repository with that name no longer has
	 * the node ID Chopin recorded.
	 */
	async mint(
		launch: { kind: LaunchKind; repository: SignerRepository },
		permissions: AppPermissions,
	): Promise<InstallationToken> {
		let { kind, repository } = launch;
		let full = `${repository.owner}/${repository.name}`;
		if (!Object.hasOwn(CEILINGS, kind)) {
			throw new SignerRefusal(
				"permissions-refused",
				`No launch of kind ${String(kind)} gets a token.`,
			);
		}
		// GitHub gives a token asked for no permissions every permission the installation has.
		if (Object.keys(permissions).length === 0) {
			throw new SignerRefusal(
				"permissions-refused",
				`A ${kind} launch's token for ${full} must ask for its permissions.`,
			);
		}
		if (!within(permissions, ceiling(kind, this.#workflowEdits(full.toLowerCase())))) {
			throw new SignerRefusal(
				"permissions-refused",
				`A ${kind} launch's token for ${full} can't hold ${canonical(permissions)}.`,
			);
		}
		if (kind !== "mcp") return this.#mint(kind, repository, permissions);
		let key = `${repository.id}\n${canonical(permissions)}`;
		for (let [held, entry] of this.#held) {
			if (entry.asked.left(entry.lasts) <= 0) this.#held.delete(held);
		}
		let known = this.#held.get(key);
		if (known) return known.token;
		// Taken before it is asked for: GitHub's expiry is counted from no later than that.
		let asked = new TwoClockMoment(this.#clock, this.#monotonic);
		let entry: HeldToken = {
			asked,
			lasts: Number.POSITIVE_INFINITY,
			token: this.#mint(kind, repository, permissions).then(async token => {
				let lasts = token.expiresAt - asked.wall - FRESH_MS;
				if (asked.left(lasts) > 0) {
					if (this.#held.get(key) === entry) entry.lasts = lasts;
					return token;
				}
				// It came back too late to share, as across a suspend while it was asked for: none of
				// those waiting for it gets it. One asked for now is theirs instead, and is shared, dated
				// from this second asking. Should that come back too late as well, nobody gets it.
				let again = new TwoClockMoment(this.#clock, this.#monotonic);
				let fresh = await this.#mint(kind, repository, permissions);
				let left = fresh.expiresAt - again.wall - FRESH_MS;
				if (again.left(left) <= 0) {
					throw new GitHubError(
						"GitHub's installation token came back too late to use, twice. Try again.",
						503,
					);
				}
				if (this.#held.get(key) === entry) {
					entry.asked = again;
					entry.lasts = left;
				}
				return fresh;
			}),
		};
		this.#held.set(key, entry);
		entry.token.catch(() => {
			if (this.#held.get(key) === entry) this.#held.delete(key);
		});
		return entry.token;
	}

	/**
	 * Forgets every token shared for the repository Chopin records as `repositoryId` (its node ID),
	 * as when GitHub stopped accepting one: the next launch's is minted anew.
	 */
	forget(repositoryId: string): void {
		for (let key of this.#held.keys()) {
			if (key.startsWith(`${repositoryId}\n`)) this.#held.delete(key);
		}
	}

	async #mint(
		kind: LaunchKind,
		repository: SignerRepository,
		permissions: AppPermissions,
	): Promise<InstallationToken> {
		let full = `${repository.owner}/${repository.name}`;
		let installation = await this.#app.installation(repository.owner, repository.name);
		if (!installation || installation.suspended) {
			throw new SignerRefusal(
				"app-not-installed",
				`Chopin's GitHub App isn't installed on ${full}.`,
			);
		}
		if (permissions.workflows !== undefined) {
			let currentName = await this.#app.repositoryCanonicalName?.(
				installation.id,
				repository.owner,
				repository.name,
				repository.id,
			).catch(() => undefined);
			if (!currentName || !this.#workflowEdits(currentName.toLowerCase())) {
				throw new SignerRefusal(
					"permissions-refused",
					`A ${kind} launch's token for ${full} can't hold workflows: its current GitHub name `
						+ "couldn't be confirmed on the workflow allow-list.",
				);
			}
		}
		let number = await this.#number(installation, repository);
		return this.#app.writeToken(installation.id, number, permissions);
	}

	#number(installation: AppInstallation, repository: SignerRepository): Promise<number> {
		let known = this.#numbers.get(repository.id);
		if (known) return known;
		let found = this.#app.repositoryNumber(
			installation.id,
			repository.owner,
			repository.name,
			repository.id,
		).then(number => {
			if (number === undefined) {
				throw new SignerRefusal(
					"repository-not-found",
					`GitHub's ${repository.owner}/${repository.name} isn't the repository Chopin recorded: it `
						+ "was deleted, or its name now belongs to another repository.",
				);
			}
			return number;
		});
		this.#numbers.set(repository.id, found);
		found.catch(() => {
			if (this.#numbers.get(repository.id) === found) this.#numbers.delete(repository.id);
		});
		return found;
	}
}
