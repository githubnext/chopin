/**
 * The installation tokens the git proxy reaches GitHub with. It asks the signer (Chopin's server
 * until a separate signer runs) at `POST /api/internal/git/installation-token`, presenting the
 * launch's git token, and keeps each answer for one person, repository and permission set until 5
 * minutes before it expires. A kept token never stands in for the per-request access check: the
 * proxy asks that on every request first.
 */

import type { InternalClient } from "./internal";
import type { InstallationTokenWire } from "../github/installation-tokens";

/** How long before its expiry a kept token is replaced. */
export const RENEW_BEFORE_MS = 5 * 60_000;
/** The most tokens kept at once; the oldest goes first. */
const MAX_KEPT = 1024;

export type ProxyToken = { token: string; expiresAt: number; workflowEdits?: boolean };

/** A refusal the signer gave, with words safe to show the client. */
export class SignerRefusal extends Error {
	override name = "SignerRefusal";
	constructor(readonly status: 401 | 403, message: string) {
		super(message);
	}
}

export type ProxyTokenRequest = {
	gitToken: string;
	repositoryId: string;
	userId: string;
	permissions: InstallationTokenWire["permissions"];
	/** Whether workflow edits are expected for this write request (part of cache key). */
	workflowEdits?: boolean;
	/** Current GitHub `owner/name` resolved by node ID; forwarded on writes so renames lose workflow edits. */
	repositoryFullName?: string;
};

export class ProxyInstallationTokens {
	#client: InternalClient;
	#now: () => number;
	#kept = new Map<string, Promise<ProxyToken>>();

	constructor(client: InternalClient, now: () => number = Date.now) {
		this.#client = client;
		this.#now = now;
	}

	/** A token for `request`'s repository and set, kept or newly minted for this person. */
	async get(request: ProxyTokenRequest): Promise<ProxyToken> {
		let scope = request.permissions === "write" && request.workflowEdits
			? "write:workflows"
			: request.permissions;
		let nameKey = request.permissions === "write" && request.repositoryFullName
			? request.repositoryFullName.toLowerCase()
			: "";
		let key = `${request.userId}\n${request.repositoryId}\n${scope}\n${nameKey}`;
		let kept = this.#kept.get(key);
		if (kept) {
			let token = await kept.catch(() => undefined);
			if (token && token.expiresAt - RENEW_BEFORE_MS > this.#now()) return token;
			if (this.#kept.get(key) === kept) this.#kept.delete(key);
		}
		let minting = this.#mint(request);
		this.#kept.set(key, minting);
		if (this.#kept.size > MAX_KEPT) this.#kept.delete(this.#kept.keys().next().value!);
		minting.catch(() => {
			if (this.#kept.get(key) === minting) this.#kept.delete(key);
		});
		return minting;
	}

	/** Drops every kept token for a repository, as after GitHub refused one. */
	forget(repositoryId: string): void {
		for (let key of this.#kept.keys()) {
			if (key.split("\n")[1] === repositoryId) this.#kept.delete(key);
		}
	}

	async #mint(request: ProxyTokenRequest): Promise<ProxyToken> {
		let wire: InstallationTokenWire = {
			token: request.gitToken,
			repositoryId: request.repositoryId,
			permissions: request.permissions,
			...(request.repositoryFullName ? { repositoryFullName: request.repositoryFullName } : {}),
		};
		let { status, body } = await this.#client.post("/api/internal/git/installation-token", wire);
		let answer = (body ?? {}) as Record<string, unknown>;
		if (status === 200) {
			let { token, expiresAt, workflowEdits } = answer;
			if (
				typeof token === "string" && token.length > 0 && token.length <= 512
				&& typeof expiresAt === "number" && Number.isSafeInteger(expiresAt)
				&& (workflowEdits === undefined || typeof workflowEdits === "boolean")
			) {
				return {
					token,
					expiresAt,
					...(workflowEdits ? { workflowEdits: true } : {}),
				};
			}
			throw new Error("the signer answered with no token");
		}
		if (status === 401 || status === 403) {
			let message = typeof answer.message === "string" && answer.message.length <= 512
				? answer.message
				: "Chopin won't let this launch reach its repository on GitHub.";
			throw new SignerRefusal(status, message);
		}
		throw new Error(`the signer answered ${status}`);
	}
}
