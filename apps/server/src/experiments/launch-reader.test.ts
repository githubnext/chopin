import { describe, expect, it } from "bun:test";

import { GitHubError } from "../github/client";
import {
	launchRepository,
	READER_FRESH_MS,
	repositoryReader,
	withRepositoryReader,
} from "./launch-reader";

import type { GitHubApp } from "../github/app";

// Now, as the reads with no clock of their own see it too.
const NOW = Date.now();

/** A GitHub App installed on octo-org/score, whose tokens last an hour from when they are minted. */
function app(installed = true) {
	let minted: Array<{ installation: string; name: string; permissions: Record<string, string> }> =
		[];
	let at = { now: NOW };
	/** The token each read was made with. */
	let readWith: string[] = [];
	let github: GitHubApp = {
		installation: async (owner, name) =>
			installed && `${owner}/${name}` === "octo-org/score"
				? {
					id: "77",
					suspended: false,
					permissions: { contents: "write", metadata: "read", pull_requests: "write" },
				}
				: undefined,
		token: async (installation, name, permissions) => {
			minted.push({ installation, name, permissions });
			return { token: `ghs_read_${minted.length}`, expiresAt: at.now + 3_600_000, permissions };
		},
		writeToken: async (): Promise<never> => {
			throw new Error("a reader never writes");
		},
		repositoryNumber: async () => undefined,
		revoke: async () => {},
		account: async () => undefined,
		canPush: async () => false,
		memberOf: async () => undefined,
		repositoryFor: async (token, owner, name, person) => {
			readWith.push(token);
			return {
				id: "R_score",
				owner,
				name,
				fullName: `${owner}/${name}`,
				private: true,
				url: `https://github.test/${owner}/${name}`,
				defaultBranch: "main",
				permissions: { pull: true, push: person.login === "alice", admin: false },
			};
		},
	};
	return { github, minted, at, readWith };
}

describe("a repository's reader, for reading it on a guest launch's behalf", () => {
	it("is one read-only token of the App for that repository, kept and shared while it is fresh", async () => {
		let { github, minted } = app();
		let [first, second] = await Promise.all([
			repositoryReader(github, "octo-org", "score", NOW),
			repositoryReader(github, "Octo-Org", "Score", NOW),
		]);
		expect(first).toEqual({ token: "ghs_read_1" });
		expect(second).toEqual(first);
		expect(await repositoryReader(github, "octo-org", "score", NOW + 45 * 60_000)).toEqual(first);
		expect(minted).toEqual([{
			installation: "77",
			name: "score",
			permissions: { contents: "read", metadata: "read", pull_requests: "read" },
		}]);
	});

	it("reads pull requests only where the installation may", async () => {
		let { github, minted } = app();
		github.installation = async () => ({
			id: "78",
			suspended: false,
			permissions: { contents: "read", metadata: "read" },
		});
		await repositoryReader(github, "octo-org", "score", NOW);
		expect(minted.map(value => value.permissions)).toEqual([
			{ contents: "read", metadata: "read" },
		]);
	});

	it("is minted again once it would lapse soon", async () => {
		let { github, minted, at } = app();
		await repositoryReader(github, "octo-org", "score", NOW);
		at.now = NOW + 3_600_000 - READER_FRESH_MS;
		expect(await repositoryReader(github, "octo-org", "score", at.now)).toEqual({
			token: "ghs_read_2",
		});
		expect(minted).toHaveLength(2);
	});

	it("is none where the App isn't installed", async () => {
		let { github, minted } = app(false);
		expect(await repositoryReader(github, "octo-org", "score", NOW)).toBeUndefined();
		expect(minted).toEqual([]);
	});

	it("is forgotten once GitHub no longer takes it, and the read is made once more with a new one", async () => {
		let { github, minted } = app();
		let tried: string[] = [];
		let read = await withRepositoryReader(github, "octo-org", "score", async token => {
			tried.push(token);
			if (token === "ghs_read_1") throw new GitHubError("Bad credentials", 401);
			return "read";
		});
		expect(read).toBe("read");
		expect(tried).toEqual(["ghs_read_1", "ghs_read_2"]);
		// Once more is all: a second refusal is the caller's.
		let error = await withRepositoryReader(github, "octo-org", "score", async () => {
			throw new GitHubError("Bad credentials", 401);
		}).catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(GitHubError);
		expect(minted).toHaveLength(3);
	});

	it("reads the repository with the role of the person the launch is for, never anyone else's", async () => {
		let { github, readWith } = app();
		let alice = await launchRepository(github, "octo-org", "score", {
			login: "alice",
			nodeId: "U_a",
		});
		expect(alice).toMatchObject({ id: "R_score", permissions: { push: true } });
		expect(readWith).toEqual(["ghs_read_1"]);
		let bob = await launchRepository(github, "octo-org", "score", { login: "bob", nodeId: "U_b" });
		expect(bob?.permissions.push).toBe(false);
		expect(
			await launchRepository(app(false).github, "octo-org", "score", {
				login: "alice",
				nodeId: "U_a",
			}),
		).toBeUndefined();
	});
});
