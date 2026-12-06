/**
 * Whether the sender of a message waiting in line may still edit its document, asked just before
 * the message's turn would start (`Room.writes`).
 *
 * With a login of theirs in this process, their own token is asked, as `chat:send` asks it. With
 * none, which is usual right after a restart (before their tab is back) and for an MCP caller,
 * GitHub is asked with the Chopin App's own installation token whether the same account may push to
 * the same repository: a repository made at the same owner and name since is not the one it was
 * sent for.
 * `undefined` means neither could answer: the message keeps waiting and is asked about again later;
 * it is never let go for want of an answer.
 */

import type { GitHubApp } from "../github/app";

type Repository = { id: string; owner: string; name: string };

export type SenderAccessDeps<Login extends { user: { id: string } }> = {
	/** A login of the sender's in this process, the one they sent from first. */
	login: (userId: string, sessionId?: string) => Promise<Login | undefined>;
	/** The repository as that login reads it now; nothing when it cannot see it. */
	repository: (
		login: Login,
		owner: string,
		name: string,
	) => Promise<{ id: string; permissions: { push?: boolean; admin?: boolean } } | undefined>;
	/** The Chopin GitHub App, where the deployment has one. */
	app?: Pick<GitHubApp, "installation" | "token" | "repositoryFor" | "revoke">;
	log?: (message: string, err: unknown) => void;
};

export async function senderWrites<Login extends { user: { id: string } }>(
	deps: SenderAccessDeps<Login>,
	repository: Repository,
	userId: string,
	sessionId: string | undefined,
	handle: string,
): Promise<boolean | undefined> {
	let log = deps.log ?? ((message, err) => console.error(message, err));
	let login = await deps.login(userId, sessionId).catch(() => undefined);
	if (login && login.user.id === userId) {
		try {
			let access = await deps.repository(login, repository.owner, repository.name);
			if (!access || access.id !== repository.id) return false;
			return !!(access.permissions.push || access.permissions.admin);
		} catch (err) {
			log("chopin: could not read a waiting message's sender's access with their login -", err);
		}
	}
	let app = deps.app;
	if (!app) return undefined;
	try {
		let installation = await app.installation(repository.owner, repository.name);
		if (!installation || installation.suspended) return undefined;
		let minted = await app.token(installation.id, repository.name, { metadata: "read" });
		try {
			// A login can change hands, and an owner and name too: the role read is the sender's own
			// account's (`nodeId`), in the repository it was sent for (`id`).
			let found = await app.repositoryFor(minted.token, repository.owner, repository.name, {
				login: handle,
				nodeId: userId,
			});
			if (!found || found.id !== repository.id) return false;
			return found.permissions.push || found.permissions.admin;
		} finally {
			void app.revoke(minted.token).catch(() => {});
		}
	} catch (err) {
		log("chopin: GitHub could not say whether a waiting message's sender can edit -", err);
		return undefined;
	}
}
