import { GitHubError } from "../github/client";

import type { AllowedTeam } from "./config";
import type { GitHubApp } from "../github/app";
import type { GitHubTeamIds } from "../github/client";
import type { Lease } from "../storage/model";
import type { AllowedTeamStore } from "../storage/port";

/** How long what an entry's slug names is relied on before the App is asked again. */
export const TEAM_RECHECK_MS = 10 * 60_000;

type Entry = {
	team: AllowedTeam;
	/** The team the entry is bound to, once it is. */
	bound?: GitHubTeamIds;
	/** Whether the slug named another team than the bound one when last asked. */
	moved: boolean;
	/** When the App last answered about the slug. */
	checkedAt?: number;
	checking?: Promise<void>;
};

function same(a: GitHubTeamIds, b: GitHubTeamIds): boolean {
	return a.organizationId === b.organizationId && a.teamId === b.teamId;
}

function named(ids: GitHubTeamIds): string {
	return `team ${ids.teamId} of organization ${ids.organizationId}`;
}

/**
 * The team each GITHUB_ALLOWED_TEAMS entry admits the members of, by GitHub's ids for it. A slug is
 * free for anyone in the organization once its team is renamed or deleted, so the entry is bound to
 * the team its slug names the first time it is used, as the App's installation on the organization
 * reads it, and that binding is kept in storage: a team made later with the same slug, before or
 * after a restart, never takes the entry over. While the slug names another team, the entry admits
 * nobody; while it names none, the team it was bound to (renamed, or gone) still answers for it.
 */
export class AllowedTeams {
	readonly #entries: Map<string, Entry>;
	readonly #app: Pick<GitHubApp, "team"> | undefined;
	readonly #store: AllowedTeamStore;
	readonly #lease: () => Lease;
	readonly #clock: () => number;
	readonly #log: Pick<Console, "info" | "warn" | "error">;
	#loading: Promise<void> | undefined;

	constructor(teams: readonly AllowedTeam[], options: {
		app: Pick<GitHubApp, "team"> | undefined;
		store: AllowedTeamStore;
		lease?: () => Lease;
		clock?: () => number;
		log?: Pick<Console, "info" | "warn" | "error">;
	}) {
		this.#entries = new Map(
			teams.map(team => [`${team.organization}/${team.slug}`, { team, moved: false }]),
		);
		this.#app = options.app;
		this.#store = options.store;
		this.#lease = options.lease ?? (() => {
			throw new Error("binding an allowed team needs the writer lease");
		});
		this.#clock = options.clock ?? Date.now;
		this.#log = options.log ?? console;
	}

	/**
	 * Once the writer lease is held: forgets the teams of entries GITHUB_ALLOWED_TEAMS no longer
	 * lists, even when it lists none, and binds or checks each it lists now rather than at its first
	 * use, so a listed team is bound before anyone could take its slug. What can't be done now is
	 * logged, and done again at the entry's next use.
	 */
	async sync(): Promise<void> {
		try {
			await this.#load();
		} catch (err) {
			this.#log.warn("chopin: couldn't read the teams GITHUB_ALLOWED_TEAMS is bound to -", err);
			return;
		}
		await Promise.all(
			[...this.#entries.values()].map(entry => this.ids(entry.team).catch(() => {})),
		);
	}

	/**
	 * The team `team` admits the members of now; none where it admits nobody. Throws a GitHubError
	 * where that can't be told yet: the entry isn't bound and the App can't say what its slug names.
	 */
	async ids(team: AllowedTeam): Promise<GitHubTeamIds | undefined> {
		let entry = this.#entries.get(`${team.organization}/${team.slug}`);
		if (!entry) return undefined;
		try {
			await this.#load();
			if (entry.checkedAt === undefined || this.#clock() - entry.checkedAt >= TEAM_RECHECK_MS) {
				entry.checking ??= this.#check(entry).finally(() => {
					entry.checking = undefined;
				});
				await entry.checking;
			}
		} catch (err) {
			// A bound entry keeps its team until the App can be asked again; an unbound one is asked
			// again at its next use.
			let key = `${entry.team.organization}/${entry.team.slug}`;
			if (entry.bound) {
				entry.checkedAt = this.#clock();
				this.#log.warn(
					`chopin: couldn't check which team ${key} in GITHUB_ALLOWED_TEAMS names now; it admits `
						+ `the members of ${named(entry.bound)}, which it was bound to, until it can -`,
					err,
				);
			} else {
				this.#log.warn(
					`chopin: couldn't tell which team ${key} in GITHUB_ALLOWED_TEAMS names -`,
					err,
				);
			}
		}
		if (entry.moved) return undefined;
		if (entry.bound) return entry.bound;
		if (entry.checkedAt !== undefined) return undefined;
		throw new GitHubError("GitHub team membership is temporarily unavailable", 503);
	}

	/**
	 * Reads the bindings kept, and forgets those of entries GITHUB_ALLOWED_TEAMS no longer lists;
	 * one that couldn't be forgotten is tried again at the next read.
	 */
	#load(): Promise<void> {
		this.#loading ??= (async () => {
			let unforgotten = false;
			for (let kept of await this.#store.list()) {
				let entry = this.#entries.get(kept.entry);
				if (entry) {
					entry.bound = { organizationId: kept.organizationId, teamId: kept.teamId };
					continue;
				}
				await Promise.resolve().then(() => this.#store.forget(this.#lease(), kept.entry)).then(
					() =>
						this.#log.info(
							`chopin: forgot ${named(kept)}, bound to ${kept.entry}, `
								+ "which GITHUB_ALLOWED_TEAMS no longer lists",
						),
					err => {
						unforgotten = true;
						this.#log.warn(`chopin: couldn't forget the team bound to ${kept.entry} -`, err);
					},
				);
			}
			if (unforgotten) this.#loading = undefined;
		})().catch(err => {
			this.#loading = undefined;
			throw err;
		});
		return this.#loading;
	}

	async #check(entry: Entry): Promise<void> {
		let key = `${entry.team.organization}/${entry.team.slug}`;
		let now = await this.#app?.team?.(entry.team.organization, entry.team.slug);
		if (now === undefined) {
			throw new GitHubError(`The GitHub App can't read the teams of ${entry.team.organization}`);
		}
		if (now === null) {
			entry.moved = false;
			if (entry.bound) {
				this.#log.warn(
					`chopin: ${key} in GITHUB_ALLOWED_TEAMS names no team now; it admits the members of `
						+ `${named(entry.bound)}, which it was bound to, while that team exists. If the team `
						+ "was renamed, list its new slug.",
				);
			} else {
				this.#log.error(
					`chopin: ${key} in GITHUB_ALLOWED_TEAMS names no team, so it admits nobody, and a team `
						+ "made with that slug later would be bound to it. Check the slug in the team's URL.",
				);
			}
		} else {
			if (!entry.bound) {
				let kept = await this.#store.bind(this.#lease(), {
					entry: key,
					...now,
					boundAt: new Date(this.#clock()),
				});
				entry.bound = { organizationId: kept.organizationId, teamId: kept.teamId };
				this.#log.info(`chopin: ${key} in GITHUB_ALLOWED_TEAMS is bound to ${named(entry.bound)}`);
			}
			entry.moved = !same(entry.bound, now);
			if (entry.moved) {
				this.#log.error(
					`chopin: ${key} in GITHUB_ALLOWED_TEAMS now names ${named(now)}, not `
						+ `${named(entry.bound)}, which it was bound to; it admits nobody until it names that `
						+ "team again. If the team was replaced on purpose, take the entry out of "
						+ "GITHUB_ALLOWED_TEAMS, restart Chopin, then put it back and restart again.",
				);
			}
		}
		entry.checkedAt = this.#clock();
	}
}
