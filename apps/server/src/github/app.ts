/**
 * The GitHub App acting as itself: it signs a short JWT with its key (see `AppKey`), finds its
 * installation on a repository, and mints installation tokens limited to that one repository and
 * the permissions asked for. Those tokens push and open pull requests as the App's bot.
 */

import { GitHubError } from "./client";

import type { AppCredentials } from "../auth/config";
import type { GitHubTeamIds, Repository } from "./client";

/** GitHub's permission names and levels, as its installation endpoints use them. */
export type AppPermissions = Record<string, "read" | "write">;

/**
 * Permissions that only read. Any part of Chopin may mint a token with these for itself; a token
 * that can write is minted by the signer alone (`AppSigner`), for one launch's repository.
 */
export type ReadPermissions = Record<string, "read">;

export type AppInstallation = {
	id: string;
	suspended: boolean;
	permissions: Record<string, string>;
};

export type InstallationToken = {
	token: string;
	/** Milliseconds since the epoch. */
	expiresAt: number;
	permissions: Record<string, string>;
};

/** A GitHub account as `GET /users/{login}` describes it. */
export type GitHubAccount = { login: string; id: number; nodeId: string; name?: string };

export interface GitHubApp {
	/** The App's installation that covers `owner/name`, or none. */
	installation(owner: string, name: string): Promise<AppInstallation | undefined>;
	/** A token of `installation` for the one repository `name` with exactly `permissions`, all reads. */
	token(
		installation: string,
		name: string,
		permissions: ReadPermissions,
	): Promise<InstallationToken>;
	/**
	 * A token of `installation` for the one repository GitHub numbers `repository`, with exactly
	 * `permissions`, which may write. Only the signer (`AppSigner`) asks for one.
	 */
	writeToken(
		installation: string,
		repository: number,
		permissions: AppPermissions,
	): Promise<InstallationToken>;
	/**
	 * A token of `installation` for exactly the repository GitHub numbers `repositoryId`, with
	 * exactly `permissions`: a repository renamed, or another made under the old name, is never
	 * reached by it. Optional for Apps that never act for the pull request tools.
	 */
	repositoryToken?(
		installation: string,
		repositoryId: number,
		permissions: AppPermissions,
	): Promise<InstallationToken>;
	/** GitHub's number for `owner/name` while its node ID is still `nodeId`. */
	repositoryNumber(
		installation: string,
		owner: string,
		name: string,
		nodeId: string,
	): Promise<number | undefined>;
	/** Gives an installation token back before it expires. */
	revoke(token: string): Promise<void>;
	/** A GitHub account by login, read with `token`; none when there is no such account. */
	account(token: string, login: string): Promise<GitHubAccount | undefined>;
	/** Whether `login` may push to `owner/name` (write, maintain or admin), read with `token`. */
	canPush(token: string, owner: string, name: string, login: string): Promise<boolean>;
	/**
	 * `owner/name` read with `token`, with the role in it of the person whose GitHub login and node
	 * ID `person` names: none of theirs where they aren't a collaborator or the login now names
	 * someone else. Undefined when `token` can't see the repository.
	 */
	repositoryFor(
		token: string,
		owner: string,
		name: string,
		person: { login: string; nodeId: string },
	): Promise<Repository | undefined>;
	/**
	 * Whether `login` is an active member or owner of `organization`, or with `team`, an active
	 * member of that team there (its child teams' members included, as GitHub counts them), asked
	 * with a token of the App's installation there that only reads its members, given back at once.
	 * Undefined where the App isn't installed on it or may not read its members, or GitHub's answer
	 * isn't a membership.
	 */
	memberOf(
		organization: string,
		login: string,
		team?: GitHubTeamIds,
	): Promise<boolean | undefined>;
	/**
	 * GitHub's ids for the team `slug` in `organization`, asked as `memberOf` asks: null where the
	 * organization has no team by that slug, undefined where the App can't ask. Optional for Apps
	 * that never bind a team.
	 */
	team?(organization: string, slug: string): Promise<GitHubTeamIds | null | undefined>;
	/**
	 * The repository whose node ID is `nodeId`, read with `token`: its numeric ID and its
	 * `owner/name` now. Undefined when `token` can't see it. Optional for Apps that never mint by ID.
	 */
	repositoryByNodeId?(
		token: string,
		nodeId: string,
	): Promise<{ databaseId: number; fullName: string } | undefined>;
	/**
	 * A token of `installation` for exactly the repository whose numeric ID is `repositoryId`, with
	 * exactly `permissions`. Throws, having revoked the token, unless GitHub's answer names that one
	 * repository alone and grants nothing past `permissions`. Optional for Apps that never mint by ID.
	 */
	tokenForRepositoryId?(
		installation: string,
		repositoryId: number,
		permissions: AppPermissions,
	): Promise<InstallationToken>;
}

type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const REQUEST_TIMEOUT_MS = 15_000;
/** GitHub accepts an App JWT for at most ten minutes; this one is made for nine and reused for eight. */
const JWT_LIFETIME_S = 9 * 60;
const JWT_REUSE_MS = 8 * 60_000;
/** A key that can't sign is reported at most this often, however many requests fail on it. */
const SIGNING_LOG_MS = 60_000;
/**
 * How long the App's installation on a repository is remembered: every launch on a paired machine
 * asks for it, and it changes only when someone installs, suspends or removes the App.
 */
export const INSTALLATION_CACHE_MS = 5 * 60_000;

function base64url(value: string | Uint8Array) {
	return Buffer.from(value).toString("base64url");
}

function record(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value)
		? value as Record<string, unknown>
		: undefined;
}

function isId(value: unknown): value is number {
	return Number.isSafeInteger(value) && (value as number) > 0;
}

function levels(value: unknown): Record<string, string> {
	let result: Record<string, string> = {};
	for (let [name, level] of Object.entries(record(value) ?? {})) {
		if (typeof level === "string") result[name] = level;
	}
	return result;
}

export class GitHubAppClient implements GitHubApp {
	readonly #credentials: AppCredentials;
	readonly #fetch: Fetch;
	readonly #api: string;
	readonly #clock: () => number;
	readonly #log: (line: string) => void;
	#jwt: { value: Promise<string>; until: number } | undefined;
	#signingLogged = Number.NEGATIVE_INFINITY;
	/** Installations found, by `owner/name` in lowercase: asked once however many ask at once. */
	#installations = new Map<
		string,
		{ until: number; found: Promise<AppInstallation | undefined> }
	>();

	constructor(
		credentials: AppCredentials,
		options: {
			fetch?: Fetch;
			api?: string;
			clock?: () => number;
			log?: (line: string) => void;
		} = {},
	) {
		this.#credentials = credentials;
		this.#log = options.log ?? (line => console.error(line));
		this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
		this.#api = options.api ?? "https://api.github.com";
		this.#clock = options.clock ?? Date.now;
	}

	/**
	 * The App's JWT (RS256), issued a minute early so a slightly fast GitHub clock accepts it. One is
	 * signed at a time however many ask at once, and a failed signing is asked again next time.
	 */
	jwt(): Promise<string> {
		let now = this.#clock();
		if (this.#jwt && this.#jwt.until > now) return this.#jwt.value;
		let seconds = Math.floor(now / 1000);
		let header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
		let payload = base64url(
			JSON.stringify({
				iat: seconds - 60,
				exp: seconds + JWT_LIFETIME_S,
				iss: this.#credentials.id,
			}),
		);
		let input = `${header}.${payload}`;
		let entry = {
			until: now + JWT_REUSE_MS,
			value: this.#credentials.key.signRs256(Buffer.from(input)).then(
				signature => `${input}.${base64url(signature)}`,
				error => {
					if (now - this.#signingLogged >= SIGNING_LOG_MS) {
						this.#signingLogged = now;
						this.#log(
							`chopin: could not sign the GitHub App's token - ${(error as Error).message}`,
						);
					}
					throw new GitHubError("Chopin can't act as its GitHub App right now", 502, {
						cause: error,
					});
				},
			),
		};
		this.#jwt = entry;
		entry.value.catch(() => {
			if (this.#jwt === entry) this.#jwt = undefined;
		});
		return entry.value;
	}

	/** The numeric ID of the App GitHub takes this server's JWTs for. */
	async app(): Promise<{ id: string }> {
		let response = await this.#request("/app", await this.jwt());
		let item = record(await response!.json().catch(() => undefined));
		if (!item || !isId(item.id)) throw new GitHubError("GitHub returned an invalid App");
		return { id: String(item.id) };
	}

	/**
	 * Remembered for `INSTALLATION_CACHE_MS` once found and not suspended; a repository without one,
	 * or a suspended one, is asked again each time, so installing or resuming the App takes effect at
	 * once. GitHub refusing a token of a remembered installation (401 or 404) forgets it.
	 */
	async installation(owner: string, name: string): Promise<AppInstallation | undefined> {
		let key = `${owner}/${name}`.toLowerCase();
		let now = this.#clock();
		for (let [held, entry] of this.#installations) {
			if (entry.until <= now) this.#installations.delete(held);
		}
		let known = this.#installations.get(key);
		if (known) return known.found;
		let entry = { until: now + INSTALLATION_CACHE_MS, found: this.#installation(owner, name) };
		this.#installations.set(key, entry);
		let forget = () => {
			if (this.#installations.get(key) === entry) this.#installations.delete(key);
		};
		entry.found.then(found => {
			if (!found || found.suspended) forget();
		}, forget);
		return entry.found;
	}

	async #installation(owner: string, name: string): Promise<AppInstallation | undefined> {
		let response = await this.#request(
			`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/installation`,
			await this.jwt(),
			{ missing: true },
		);
		if (!response) return undefined;
		let item = record(await response.json().catch(() => undefined));
		if (!item || !Number.isSafeInteger(item.id) || (item.id as number) <= 0) {
			throw new GitHubError("GitHub returned an invalid installation");
		}
		return {
			id: String(item.id),
			suspended: item.suspended_at !== null && item.suspended_at !== undefined,
			permissions: levels(item.permissions),
		};
	}

	/**
	 * A token of `installation` for the one repository `name`, with exactly `permissions`, which only
	 * read and are never none: GitHub gives a token asked for no permissions every permission the
	 * installation has. Its answer is checked as `writeToken`'s is.
	 */
	async token(
		installation: string,
		name: string,
		permissions: ReadPermissions,
	): Promise<InstallationToken> {
		if (Object.values(permissions).some(level => level !== "read")) {
			throw new TypeError("A token that can write is minted by the signer alone");
		}
		if (Object.keys(permissions).length === 0) {
			throw new TypeError("A token that only reads asks for what it reads");
		}
		return await this.#mint(installation, { repositories: [name], permissions }, {
			repository: found =>
				typeof found.name === "string"
				&& found.name.toLowerCase() === name.toLowerCase(),
			permissions,
		});
	}

	/**
	 * A token of `installation` for the one repository GitHub numbers `repository`, with exactly
	 * `permissions`: what `AppSigner` alone asks for. GitHub's answer must name that repository and
	 * no other, and grant exactly `permissions`; any other is given back and refused.
	 */
	async writeToken(
		installation: string,
		repository: number,
		permissions: AppPermissions,
	): Promise<InstallationToken> {
		return await this.#mint(installation, { repository_ids: [repository], permissions }, {
			repository: found => found.id === repository,
			permissions,
		});
	}

	async repositoryToken(
		installation: string,
		repositoryId: number,
		permissions: AppPermissions,
	): Promise<InstallationToken> {
		return await this.#mint(installation, { repository_ids: [repositoryId], permissions }, {
			repository: found => found.id === repositoryId,
			permissions,
		});
	}

	/**
	 * GitHub's number for `owner/name`, read with a token of `installation` that only reads metadata,
	 * given back at once, while its node ID is still `nodeId`: undefined where it isn't, as when the
	 * name now belongs to another repository, or where there's no such repository.
	 */
	async repositoryNumber(
		installation: string,
		owner: string,
		name: string,
		nodeId: string,
	): Promise<number | undefined> {
		let reader = await this.token(installation, name, { metadata: "read" });
		try {
			let response = await this.#request(
				`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`,
				reader.token,
				{ missing: true },
			);
			if (!response) return undefined;
			let item = record(await response.json().catch(() => undefined));
			if (!item || !isId(item.id) || typeof item.node_id !== "string") {
				throw new GitHubError("GitHub returned an invalid repository");
			}
			return item.node_id === nodeId ? item.id : undefined;
		} finally {
			await this.revoke(reader.token).catch(() => {});
		}
	}

	/**
	 * An installation token GitHub mints for `body`, returned only when its answer is evidence of the
	 * token asked for: a token and its expiry; exactly one repository, the one `expected.repository`
	 * accepts, unless it names none; and exactly `expected.permissions`, plus the `metadata: read`
	 * GitHub adds to every installation token (or, for one that names no repository, may add).
	 * Anything else, malformed included, is given back, whenever GitHub's answer has a token to give
	 * back, and refused.
	 */
	async #mint(
		installation: string,
		body: Record<string, unknown>,
		expected: {
			repository?: (found: Record<string, unknown>) => boolean;
			permissions: Record<string, string>;
		},
	): Promise<InstallationToken> {
		let response;
		try {
			response = await this.#request(
				`/app/installations/${encodeURIComponent(installation)}/access_tokens`,
				await this.jwt(),
				{ body },
			);
		} catch (error) {
			// The installation is gone, or no longer the App's: it is asked for again next time.
			if (error instanceof GitHubError && (error.status === 401 || error.status === 404)) {
				for (let [key, entry] of this.#installations) {
					void entry.found.then(found => {
						if (found?.id === installation && this.#installations.get(key) === entry) {
							this.#installations.delete(key);
						}
					}, () => {});
				}
			}
			throw error;
		}
		let item = record(await response!.json().catch(() => undefined));
		let token = typeof item?.token === "string" && item.token ? item.token : undefined;
		if (!item || !token) throw new GitHubError("GitHub returned an invalid installation token");
		let refuse = async (message: string): Promise<never> => {
			await this.revoke(token).catch(() => {});
			throw new GitHubError(message);
		};
		let expiresAt = typeof item.expires_at === "string" ? Date.parse(item.expires_at) : NaN;
		if (Number.isNaN(expiresAt)) {
			return await refuse("GitHub returned an invalid installation token");
		}
		if (expected.repository) {
			let named = Array.isArray(item.repositories) ? item.repositories : undefined;
			let only = named?.length === 1 ? record(named[0]) : undefined;
			if (!only || !expected.repository(only)) {
				return await refuse("GitHub returned a token for another repository");
			}
		}
		let granted = record(item.permissions);
		let wanted: Record<string, unknown> = { metadata: "read", ...expected.permissions };
		let optional = expected.repository || Object.hasOwn(expected.permissions, "metadata")
			? undefined
			: "metadata";
		if (
			!granted
			|| Object.entries(granted).some(([name, level]) =>
				!Object.hasOwn(wanted, name) || level !== wanted[name]
			)
			|| Object.keys(wanted).some(name => name !== optional && !Object.hasOwn(granted, name))
		) return await refuse("GitHub returned a token with other permissions than asked");
		return { token, expiresAt, permissions: levels(granted) };
	}

	async repositoryByNodeId(
		token: string,
		nodeId: string,
	): Promise<{ databaseId: number; fullName: string } | undefined> {
		let response = await this.#request("/graphql", token, {
			body: {
				query:
					"query($id: ID!) { node(id: $id) { ... on Repository { id databaseId nameWithOwner } } }",
				variables: { id: nodeId },
			},
		});
		let node = record(record(record(await response!.json().catch(() => undefined))?.data)?.node);
		if (!node || node.id === undefined) return undefined;
		if (
			node.id !== nodeId || !isId(node.databaseId) || typeof node.nameWithOwner !== "string"
		) throw new GitHubError("GitHub returned another repository");
		return { databaseId: node.databaseId, fullName: node.nameWithOwner };
	}

	async tokenForRepositoryId(
		installation: string,
		repositoryId: number,
		permissions: AppPermissions,
	): Promise<InstallationToken> {
		let response = await this.#request(
			`/app/installations/${encodeURIComponent(installation)}/access_tokens`,
			await this.jwt(),
			{ body: { repository_ids: [repositoryId], permissions } },
		);
		let item = record(await response!.json().catch(() => undefined));
		let expiresAt = typeof item?.expires_at === "string" ? Date.parse(item.expires_at) : NaN;
		let repositories = Array.isArray(item?.repositories) ? item.repositories : [];
		let only = repositories.length === 1 && record(repositories[0])?.id === repositoryId;
		if (!item || typeof item.token !== "string" || !item.token || Number.isNaN(expiresAt)) {
			throw new GitHubError("GitHub returned an invalid installation token");
		}
		let granted = levels(item.permissions);
		// Nothing GitHub grants may go past what was asked for: no other permission, no write for a read.
		let within = Object.entries(granted).every(([name, level]) =>
			permissions[name] === level || (permissions[name] === "write" && level === "read")
		);
		if (!only || !within) {
			await this.revoke(item.token);
			throw new GitHubError(
				only
					? "GitHub minted a token with more than the permissions asked for"
					: "GitHub minted a token for other repositories than the one asked for",
			);
		}
		return { token: item.token, expiresAt, permissions: granted };
	}

	/**
	 * Revokes an installation token with itself. One GitHub refuses (401) or doesn't know (404) is
	 * revoked or expired already, as when the machine that held it revoked it first.
	 */
	async revoke(token: string): Promise<void> {
		try {
			await this.#request("/installation/token", token, { method: "DELETE", missing: true });
		} catch (error) {
			if (!(error instanceof GitHubError && error.status === 401)) throw error;
		}
	}

	async account(token: string, login: string): Promise<GitHubAccount | undefined> {
		let response = await this.#request(`/users/${encodeURIComponent(login)}`, token, {
			missing: true,
		});
		if (!response) return undefined;
		let item = record(await response.json().catch(() => undefined));
		if (
			!item || typeof item.login !== "string" || !Number.isSafeInteger(item.id)
			|| typeof item.node_id !== "string"
		) throw new GitHubError("GitHub returned an invalid user");
		return {
			login: item.login,
			id: item.id as number,
			nodeId: item.node_id,
			...(typeof item.name === "string" && item.name.trim() ? { name: item.name.trim() } : {}),
		};
	}

	async canPush(token: string, owner: string, name: string, login: string): Promise<boolean> {
		let response = await this.#request(
			`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/collaborators/${
				encodeURIComponent(login)
			}/permission`,
			token,
			{ missing: true },
		);
		if (!response) return false;
		let item = record(await response.json().catch(() => undefined));
		let permissions = record(record(item?.user)?.permissions);
		if (permissions) return permissions.push === true || permissions.admin === true;
		return item?.permission === "admin" || item?.permission === "write";
	}

	async repositoryFor(
		token: string,
		owner: string,
		name: string,
		person: { login: string; nodeId: string },
	): Promise<Repository | undefined> {
		let path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
		let found = await this.#request(path, token, { missing: true });
		if (!found) return undefined;
		let item = record(await found.json().catch(() => undefined));
		let account = record(item?.owner);
		if (
			!item || !account || typeof item.node_id !== "string" || typeof account.login !== "string"
			|| typeof item.name !== "string" || typeof item.full_name !== "string"
			|| typeof item.private !== "boolean" || typeof item.html_url !== "string"
			|| typeof item.default_branch !== "string"
		) throw new GitHubError("GitHub returned an invalid repository");
		let role = await this.#request(
			`${path}/collaborators/${encodeURIComponent(person.login)}/permission`,
			token,
			{ missing: true },
		);
		let answer = role ? record(await role.json().catch(() => undefined)) : undefined;
		let user = record(answer?.user);
		let theirs = user?.node_id === person.nodeId;
		let levels = record(user?.permissions);
		let level = answer?.permission;
		let admin = theirs && (levels ? levels.admin === true : level === "admin");
		let push = theirs && (levels ? levels.push === true : level === "admin" || level === "write");
		let pull = theirs && (levels ? levels.pull === true : level !== undefined && level !== "none");
		return {
			id: item.node_id,
			owner: account.login,
			...(typeof account.avatar_url === "string" ? { ownerAvatarUrl: account.avatar_url } : {}),
			name: item.name,
			fullName: item.full_name,
			private: item.private,
			url: item.html_url,
			defaultBranch: item.default_branch,
			permissions: { pull: pull || push || admin, push: push || admin, admin },
		};
	}

	async memberOf(
		organization: string,
		login: string,
		team?: GitHubTeamIds,
	): Promise<boolean | undefined> {
		let who = encodeURIComponent(login);
		return this.#asMembersReader(organization, async token => {
			let answer = await this.#request(
				team === undefined
					? `/orgs/${encodeURIComponent(organization)}/memberships/${who}`
					: `/organizations/${team.organizationId}/team/${team.teamId}/memberships/${who}`,
				token,
				{ missing: true },
			);
			if (!answer) return false;
			let membership = record(await answer.json().catch(() => undefined));
			let roles = team === undefined
				? ["admin", "member", "billing_manager"]
				: ["member", "maintainer"];
			if (
				(membership?.state !== "active" && membership?.state !== "pending")
				|| !roles.includes(membership.role as string)
			) return undefined;
			return membership.state === "active" && membership.role !== "billing_manager";
		});
	}

	async team(organization: string, slug: string): Promise<GitHubTeamIds | null | undefined> {
		return this.#asMembersReader(organization, async token => {
			let path = `/orgs/${encodeURIComponent(organization)}/teams/${encodeURIComponent(slug)}`;
			let answer = await this.#request(path, token, { missing: true });
			if (!answer) return null;
			let team = record(await answer.json().catch(() => undefined));
			let teamId = team?.id;
			let organizationId = record(team?.organization)?.id ?? team?.organization_id;
			if (!isId(teamId) || !isId(organizationId)) {
				throw new GitHubError("GitHub returned an invalid team");
			}
			return { organizationId, teamId };
		});
	}

	/**
	 * `ask` with a token of the App's installation on `organization` that only reads its members,
	 * given back at once; undefined where the App isn't installed there or may not read its members.
	 */
	async #asMembersReader<T>(
		organization: string,
		ask: (token: string) => Promise<T>,
	): Promise<T | undefined> {
		let org = encodeURIComponent(organization);
		let found = await this.#request(`/orgs/${org}/installation`, await this.jwt(), {
			missing: true,
		});
		let installation = found ? record(await found.json().catch(() => undefined)) : undefined;
		let members = levels(installation?.permissions).members;
		if (
			!installation || !Number.isSafeInteger(installation.id)
			|| (installation.suspended_at !== null && installation.suspended_at !== undefined)
			|| (members !== "read" && members !== "write")
		) return undefined;
		let reads = { members: "read" };
		let { token } = await this.#mint(String(installation.id), { permissions: reads }, {
			permissions: reads,
		});
		try {
			return await ask(token);
		} finally {
			await this.revoke(token).catch(() => {});
		}
	}

	/** A GitHub API call; with `missing`, a 404 is no answer rather than an error. */
	async #request(
		path: string,
		bearer: string,
		options: { body?: unknown; method?: string; missing?: boolean } = {},
	): Promise<Response | undefined> {
		let response: Response;
		try {
			response = await this.#fetch(new URL(path, this.#api), {
				method: options.method ?? (options.body === undefined ? "GET" : "POST"),
				headers: {
					accept: "application/vnd.github+json",
					authorization: `Bearer ${bearer}`,
					"user-agent": "chopin",
					"x-github-api-version": "2022-11-28",
					...(options.body === undefined ? {} : { "content-type": "application/json" }),
				},
				...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
				redirect: "error",
				signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
			});
		} catch {
			throw new GitHubError("GitHub API is unavailable");
		}
		if (options.missing && response.status === 404) return undefined;
		if (!response.ok) {
			let status = [401, 403, 404, 422].includes(response.status) ? response.status : 502;
			let rateLimited = (response.status === 403 || response.status === 429)
				&& (response.headers.has("retry-after")
					|| response.headers.get("x-ratelimit-remaining") === "0");
			throw new GitHubError("GitHub API rejected the request", status, { rateLimited });
		}
		return response;
	}
}
