/**
 * A GitHub user's login, as a pattern's source to build on: 1 to 39 letters, digits, hyphens and
 * underscores, starting with a letter or digit and never ending in a hyphen. An Enterprise Managed
 * User's login ends in `_` and its enterprise's short code (`alice_corp`), so `_` is one of them.
 * Every pattern that reads a login, in a reason or a setting, builds on this one.
 */
export const GITHUB_LOGIN = "[A-Za-z0-9](?:[A-Za-z0-9_-]{0,37}[A-Za-z0-9_])?";

/** Whether `text` is a GitHub user's login (`GITHUB_LOGIN`). */
export function isGitHubLogin(text: string): boolean {
	return LOGIN.test(text);
}

const LOGIN = new RegExp(`^${GITHUB_LOGIN}$`);
