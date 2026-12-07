/**
 * The git proxy's side toward GitHub. Every URL is built from the repository's node ID, as
 * GitHub names it now, and a fixed endpoint: nothing of the client's path reaches GitHub. Requests
 * carry the installation token and only the headers git's smart HTTP protocol needs, never the
 * client's own authorization, and no redirect is followed.
 */

import { readCapped } from "./internal";

/** How long the repository's current name is kept, by ID. */
const NAME_TTL_MS = 5 * 60_000;
const MAX_NAMES = 4096;
/** The longest answer to the repository's name read. */
const MAX_REPOSITORY_ANSWER = 256 * 1024;

const FULL_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;

/** What a fetch or push asks GitHub for, after the repository. */
export type UpstreamEndpoint =
	| "info/refs?service=git-upload-pack"
	| "git-upload-pack"
	| "info/refs?service=git-receive-pack"
	| "git-receive-pack"
	| "info/lfs/objects/batch";

export type UpstreamRequest = {
	method: "GET" | "POST";
	/** Headers already checked against what the proxy forwards. */
	headers: Record<string, string>;
	body?: ReadableStream<Uint8Array>;
	signal?: AbortSignal;
};

/** Basic credentials git hosts take an installation token as. */
export function installationAuthorization(token: string): string {
	return `Basic ${Buffer.from(`x-access-token:${token}`, "utf8").toString("base64")}`;
}

export class GitHubUpstream {
	#gitBase: string;
	#apiBase: string;
	#fetch: typeof fetch;
	#now: () => number;
	#names = new Map<string, { fullName: string; until: number }>();

	constructor(options: {
		/** `https://github.com` unless a test serves git itself. */
		gitBase?: string;
		/** `https://api.github.com` unless a test serves the API itself. */
		apiBase?: string;
		fetch?: typeof fetch;
		now?: () => number;
	} = {}) {
		this.#gitBase = (options.gitBase ?? "https://github.com").replace(/\/$/, "");
		this.#apiBase = (options.apiBase ?? "https://api.github.com").replace(/\/$/, "");
		this.#fetch = options.fetch ?? fetch;
		this.#now = options.now ?? Date.now;
	}

	/**
	 * The repository's `owner/name` as GitHub names it now, read by its node ID with `token`;
	 * undefined when GitHub doesn't show it to that token.
	 */
	async fullName(repositoryId: string, token: string): Promise<string | undefined> {
		let kept = this.#names.get(repositoryId);
		if (kept && kept.until > this.#now()) return kept.fullName;
		let response = await this.#fetch(`${this.#apiBase}/graphql`, {
			method: "POST",
			headers: {
				accept: "application/vnd.github+json",
				authorization: `Bearer ${token}`,
				"content-type": "application/json",
				"user-agent": "chopin-git-proxy",
			},
			body: JSON.stringify({
				query: "query($id: ID!) { node(id: $id) { ... on Repository { id nameWithOwner } } }",
				variables: { id: repositoryId },
			}),
			redirect: "manual",
			signal: AbortSignal.timeout(10_000),
		});
		if (!response.ok) {
			await response.body?.cancel();
			throw new UpstreamError(response);
		}
		let body: unknown = JSON.parse(
			new TextDecoder().decode(await readCapped(response, MAX_REPOSITORY_ANSWER)),
		);
		let node = (body as { data?: { node?: unknown } } | undefined)?.data?.node;
		if (node === null || node === undefined) return undefined;
		let { id, nameWithOwner } = node as Record<string, unknown>;
		if (
			id !== repositoryId || typeof nameWithOwner !== "string" || !FULL_NAME.test(nameWithOwner)
		) {
			throw new Error("GitHub answered with another repository");
		}
		this.#names.set(repositoryId, { fullName: nameWithOwner, until: this.#now() + NAME_TTL_MS });
		if (this.#names.size > MAX_NAMES) this.#names.delete(this.#names.keys().next().value!);
		return nameWithOwner;
	}

	/** One smart HTTP request for the repository `fullName`, sent with `token`. */
	async git(
		fullName: string,
		endpoint: UpstreamEndpoint,
		token: string,
		request: UpstreamRequest,
	): Promise<Response> {
		if (!FULL_NAME.test(fullName)) throw new Error("not a repository name");
		return await this.#fetch(`${this.#gitBase}/${fullName}.git/${endpoint}`, {
			method: request.method,
			headers: { ...request.headers, authorization: installationAuthorization(token) },
			...(request.body ? { body: request.body, duplex: "half" } : {}),
			redirect: "manual",
			...(request.signal ? { signal: request.signal } : {}),
		} as RequestInit);
	}
}

/** GitHub answered something other than what was asked for. */
export class UpstreamError extends Error {
	override name = "UpstreamError";
	readonly status: number;
	readonly retryAfter: string | undefined;
	constructor(response: Response) {
		super(`GitHub answered ${response.status}`);
		this.status = response.status;
		this.retryAfter = retryAfterOf(response);
	}
}

/** Seconds to wait, from GitHub's `Retry-After` or its rate-limit reset, when it says either. */
export function retryAfterOf(response: Response, now = Date.now()): string | undefined {
	let after = response.headers.get("retry-after");
	if (after && /^[0-9]{1,6}$/.test(after)) return after;
	let reset = response.headers.get("x-ratelimit-reset");
	if (
		response.headers.get("x-ratelimit-remaining") === "0" && reset && /^[0-9]{1,12}$/.test(reset)
	) {
		return String(Math.max(1, Math.ceil(Number(reset) - now / 1000)));
	}
	return undefined;
}

/** Whether GitHub's answer says it is limiting the rate, primary or secondary. */
export function isRateLimited(response: Response): boolean {
	if (response.status === 429) return true;
	if (response.status !== 403) return false;
	return response.headers.get("x-ratelimit-remaining") === "0"
		|| response.headers.has("retry-after");
}
