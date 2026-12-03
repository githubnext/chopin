/**
 * How Chopin reads a repository on behalf of a guest launch: one whose requester isn't the
 * machine's owner, as every launch on a pool machine is. It never uses the machine's own GitHub
 * grant, which is its owner's, or a pool machine's, which it doesn't have. It reads with a token of
 * its GitHub App that only reads that one repository and never leaves the server, and asks GitHub
 * what the launch's requester may do there.
 */

import { GitHubError } from "../github/client";

import type { GitHubApp } from "../github/app";
import type { Repository } from "../github/client";

/** A reader this close to lapsing is minted again rather than used. */
export const READER_FRESH_MS = 10 * 60_000;

type Reader = { token: string; expiresAt: number };

let readers = new WeakMap<GitHubApp, Map<string, Promise<Reader | undefined>>>();

function held(app: GitHubApp) {
	let found = readers.get(app) ?? new Map<string, Promise<Reader | undefined>>();
	readers.set(app, found);
	return found;
}

/**
 * A read-only installation token of the App for `owner/name`, minted in the server and kept there
 * until it would lapse within `READER_FRESH_MS` (GitHub gives it an hour). Every caller shares the
 * one held. None where the App isn't installed on the repository, or its installation is suspended.
 */
export async function repositoryReader(
	app: GitHubApp,
	owner: string,
	name: string,
	now = Date.now(),
): Promise<{ token: string } | undefined> {
	let kept = held(app);
	let key = `${owner}/${name}`.toLowerCase();
	let known = kept.get(key);
	let reader = await known?.catch(() => undefined);
	if (!reader || reader.expiresAt - now <= READER_FRESH_MS) {
		if (kept.get(key) === known) {
			let minted = (async () => {
				let installation = await app.installation(owner, name);
				if (!installation || installation.suspended) return undefined;
				// Pull requests too where the installation may read them, which GitHub otherwise refuses.
				let pulls = installation.permissions.pull_requests;
				let { token, expiresAt } = await app.token(installation.id, name, {
					contents: "read",
					metadata: "read",
					...(pulls === "read" || pulls === "write" ? { pull_requests: "read" } : {}),
				});
				return { token, expiresAt };
			})();
			kept.set(key, minted);
			minted.then(found => {
				if (!found && kept.get(key) === minted) kept.delete(key);
			}, () => {
				if (kept.get(key) === minted) kept.delete(key);
			});
		}
		reader = await kept.get(key);
	}
	return reader && { token: reader.token };
}

/**
 * Runs one read of `owner/name` with its reader. A reader GitHub no longer takes (401), as one
 * revoked meanwhile, is forgotten, and the read runs once more with a new one. Undefined where
 * the App can't read the repository.
 */
export async function withRepositoryReader<T>(
	app: GitHubApp,
	owner: string,
	name: string,
	operation: (token: string) => Promise<T>,
): Promise<T | undefined> {
	for (let attempt = 0;; attempt++) {
		let reader = await repositoryReader(app, owner, name);
		if (!reader) return undefined;
		try {
			return await operation(reader.token);
		} catch (error) {
			if (attempt || !(error instanceof GitHubError && error.status === 401)) throw error;
			let kept = held(app);
			let key = `${owner}/${name}`.toLowerCase();
			let current = await kept.get(key)?.catch(() => undefined);
			if (current?.token === reader.token) kept.delete(key);
		}
	}
}

/**
 * `owner/name` as the launch's requester, `person`, may use it: read with the repository's reader,
 * with their own role in it. Undefined where the App can't read it.
 */
export async function launchRepository(
	app: GitHubApp,
	owner: string,
	name: string,
	person: { login: string; nodeId: string },
): Promise<Repository | undefined> {
	return await withRepositoryReader(
		app,
		owner,
		name,
		token => app.repositoryFor(token, owner, name, person),
	);
}
