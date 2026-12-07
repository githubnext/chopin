import { createHmac, randomBytes } from "node:crypto";

import { GitHubError } from "../github/client";
import { TwoClockMoment } from "../two-clocks";

import type { AuthConfig } from "./config";
import type { AllowedTeams } from "./teams";
import type { GitHub, GitHubUser } from "../github/client";

type Decision = { kind: "allowed"; user: GitHubUser } | { kind: "denied" };

type CachedDecision = {
	asked: TwoClockMoment;
	decision: Promise<Decision>;
};

/** How long a decision is relied on before it is asked again, by the wall and monotonic clocks. */
const CACHE_MS = 30_000;

const CACHE_KEY = randomBytes(32);

function tokenKey(token: string): string {
	return createHmac("sha256", CACHE_KEY).update(token).digest("base64url");
}

/** A verified GitHub identity that is outside this instance's admission policy. */
export class AdmissionDenied extends Error {
	constructor() {
		super("GitHub account is not allowed to use this Chopin instance");
		this.name = "AdmissionDenied";
	}
}

/** Resolve provider identity and the instance-wide user, organization and team policy. */
export class Admission {
	readonly #config: AuthConfig;
	readonly #github: GitHub;
	readonly #clock: () => number;
	readonly #monotonic: () => number;
	readonly #teams: AllowedTeams | undefined;
	readonly #cache = new Map<string, CachedDecision>();

	/**
	 * A decision is relied on for `CACHE_MS` by both `clock`, the wall clock, and `monotonic`, this
	 * process's monotonic clock in milliseconds (`TwoClockMoment`): setting the wall clock back
	 * doesn't stretch it, nor does a suspend. `monotonic` is `performance.now()` unless a test gives
	 * another.
	 */
	constructor(
		config: AuthConfig,
		github: GitHub,
		clock: () => number = Date.now,
		teams?: AllowedTeams,
		monotonic: () => number = () => performance.now(),
	) {
		this.#config = config;
		this.#github = github;
		this.#clock = clock;
		this.#monotonic = monotonic;
		this.#teams = teams;
	}

	get restricted(): boolean {
		return !!this.#config.allowedUsers?.size || !!this.#config.allowedOrganizations?.size
			|| !!this.#config.allowedTeams?.length;
	}

	async user(token: string): Promise<GitHubUser> {
		let decision = await this.#decision(token);
		if (decision.kind === "denied") throw new AdmissionDenied();
		return decision.user;
	}

	async allowed(token: string, expectedUserId?: string): Promise<boolean> {
		if (!this.restricted) return true;
		let decision = await this.#decision(token);
		return decision.kind === "allowed"
			&& (!expectedUserId || decision.user.id === expectedUserId);
	}

	invalidate(token: string): void {
		this.#cache.delete(tokenKey(token));
		this.#github.invalidate(token);
	}

	async #decision(token: string): Promise<Decision> {
		for (let [key, value] of this.#cache) {
			if (value.asked.left(CACHE_MS) <= 0) this.#cache.delete(key);
		}
		let key = tokenKey(token);
		let cached = this.#cache.get(key);
		if (!cached) {
			cached = {
				asked: new TwoClockMoment(this.#clock, this.#monotonic),
				decision: this.#resolve(token),
			};
			this.#cache.set(key, cached);
		}
		try {
			return await cached.decision;
		} catch (err) {
			if (this.#cache.get(key) === cached) this.#cache.delete(key);
			throw err;
		}
	}

	async #resolve(token: string): Promise<Decision> {
		let user: GitHubUser;
		try {
			user = await this.#github.user(token);
		} catch (err) {
			if (err instanceof GitHubError) {
				if (err.status === 401) throw err;
				throw new GitHubError("GitHub admission is temporarily unavailable", 503);
			}
			throw err;
		}

		if (!this.restricted) return { kind: "allowed", user };
		if (this.#config.allowedUsers?.has(user.login.toLowerCase())) {
			return { kind: "allowed", user };
		}

		// Only an active membership admits. A lookup that fails admits nobody, and stops no later
		// organization or team from admitting.
		let members = [
			...[...this.#config.allowedOrganizations ?? []].map(organization => async () => {
				let membership = await this.#github.organizationMembership(token, organization);
				return membership?.state === "active"
					&& (membership.role === "admin" || membership.role === "member");
			}),
			...(this.#config.allowedTeams ?? []).map(team => async () => {
				if (!this.#teams) {
					throw new GitHubError("GitHub team membership is temporarily unavailable", 503);
				}
				let ids = await this.#teams.ids(team);
				if (!ids) return false;
				let membership = await this.#github.teamMembership(token, ids, user.login);
				return membership?.state === "active"
					&& (membership.role === "member" || membership.role === "maintainer");
			}),
		];
		let unavailable = false;
		for (let member of members) {
			try {
				if (await member()) return { kind: "allowed", user };
			} catch (err) {
				if (err instanceof GitHubError && err.status === 401) throw err;
				if (err instanceof GitHubError) unavailable = true;
				else throw err;
			}
		}
		if (unavailable) {
			throw new GitHubError("GitHub organization membership is temporarily unavailable", 503);
		}
		return { kind: "denied" };
	}
}
