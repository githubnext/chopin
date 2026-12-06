/**
 * Whether a waiting message's sender may still edit, asked just before its turn starts: with no
 * login of theirs in this process (a restart, an MCP caller) the GitHub App is asked, and a sender
 * is never taken to have lost access for want of an answer.
 */
import { expect, test } from "bun:test";

import { senderWrites } from "./sender-access";

import type { SenderAccessDeps } from "./sender-access";

const REPOSITORY = { id: "R_score", owner: "octo-org", name: "score" };

type Login = { user: { id: string } };

/**
 * GitHub as the App sees it: `pushers` may push, every login named in `accounts` is that node id,
 * and the repository at its owner and name is `repositoryId`.
 */
function app(options: {
	installed?: boolean;
	accounts?: Record<string, string>;
	pushers?: string[];
	failing?: boolean;
	repositoryId?: string;
}) {
	let revoked: string[] = [];
	return {
		revoked,
		app: {
			installation: async () => {
				if (options.failing) throw new Error("GitHub API is unavailable");
				return options.installed === false
					? undefined
					: { id: "1", suspended: false, permissions: {} };
			},
			token: async () => ({ token: "ghs_minted", expiresAt: Date.now() + 60_000, permissions: {} }),
			repositoryFor: async (
				_token: string,
				owner: string,
				name: string,
				person: { login: string; nodeId: string },
			) => {
				// Only the person's own account's role is read: another account's login reads as none.
				let theirs = options.accounts?.[person.login] === person.nodeId;
				let push = theirs && !!options.pushers?.includes(person.login);
				return {
					id: options.repositoryId ?? REPOSITORY.id,
					owner,
					name,
					fullName: `${owner}/${name}`,
					private: true,
					url: `https://github.com/${owner}/${name}`,
					defaultBranch: "main",
					permissions: { pull: push, push, admin: false },
				};
			},
			revoke: async (token: string) => void revoked.push(token),
		} satisfies NonNullable<SenderAccessDeps<Login>["app"]>,
	};
}

function deps(
	login: Login | undefined,
	gitHub?: ReturnType<typeof app>,
	repository?: { id: string; permissions: { push?: boolean; admin?: boolean } },
): SenderAccessDeps<Login> {
	return {
		login: async () => login,
		repository: async () => repository,
		...(gitHub ? { app: gitHub.app } : {}),
		log: () => {},
	};
}

test("with no login of the sender's in this process, the App says whether they may still push", async () => {
	let gitHub = app({ accounts: { bo: "U_bo", cy: "U_cy" }, pushers: ["bo"] });
	expect(await senderWrites(deps(undefined, gitHub), REPOSITORY, "U_bo", undefined, "bo")).toBe(
		true,
	);
	expect(await senderWrites(deps(undefined, gitHub), REPOSITORY, "U_cy", undefined, "cy")).toBe(
		false,
	);
	// The token minted to ask is given back.
	expect(gitHub.revoked).toEqual(["ghs_minted", "ghs_minted"]);
});

test("a login that now names another account is not the sender's", async () => {
	let gitHub = app({ accounts: { bo: "U_someone_else" }, pushers: ["bo"] });
	expect(await senderWrites(deps(undefined, gitHub), REPOSITORY, "U_bo", undefined, "bo")).toBe(
		false,
	);
});

test("a repository made at the same owner and name since is not the one it was sent for", async () => {
	let gitHub = app({ accounts: { bo: "U_bo" }, pushers: ["bo"], repositoryId: "R_another" });
	expect(await senderWrites(deps(undefined, gitHub), REPOSITORY, "U_bo", undefined, "bo")).toBe(
		false,
	);
});

test("with no login and no App, or GitHub not answering, nothing is known: never a refusal", async () => {
	expect(await senderWrites(deps(undefined), REPOSITORY, "U_bo", undefined, "bo")).toBeUndefined();
	expect(
		await senderWrites(deps(undefined, app({ installed: false })), REPOSITORY, "U_bo", "s", "bo"),
	).toBeUndefined();
	expect(
		await senderWrites(deps(undefined, app({ failing: true })), REPOSITORY, "U_bo", "s", "bo"),
	).toBeUndefined();
});

test("with a login of the sender's, their own token is asked, as a send asks it", async () => {
	let login = { user: { id: "U_bo" } };
	let gitHub = app({ accounts: { bo: "U_bo" }, pushers: [] });
	expect(
		await senderWrites(
			deps(login, gitHub, { id: "R_score", permissions: { push: true } }),
			REPOSITORY,
			"U_bo",
			"s",
			"bo",
		),
	).toBe(true);
	expect(
		await senderWrites(
			deps(login, gitHub, { id: "R_score", permissions: { push: false } }),
			REPOSITORY,
			"U_bo",
			"s",
			"bo",
		),
	).toBe(false);
	// One that cannot see the repository any more may not edit it.
	expect(await senderWrites(deps(login, gitHub, undefined), REPOSITORY, "U_bo", "s", "bo")).toBe(
		false,
	);
	expect(gitHub.revoked).toEqual([]);
});
