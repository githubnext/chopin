/**
 * Which repository and which git endpoint a request to the git proxy names. A launch's git reaches
 * its repository as `<origin>/git/<owner>/<repo>`, which its client may write with `.git` or `/` at
 * the end. A path in any other shape, a neighbouring repository's included, is never read as this
 * one.
 */

/** The git endpoints the proxy knows, after the repository. */
export const GIT_ENDPOINTS = [
	"info/refs",
	"git-upload-pack",
	"git-receive-pack",
	"info/lfs/objects/batch",
] as const;
export type GitEndpoint = (typeof GIT_ENDPOINTS)[number];

export type GitPath = { owner: string; name: string; endpoint: GitEndpoint };

/** A GitHub account name: letters, digits and single hyphens, never starting with one. */
const OWNER = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
/** A GitHub repository name: letters, digits, `.`, `_` and `-`. */
const NAME = /^[A-Za-z0-9._-]{1,100}$/;

/**
 * The repository and endpoint `pathname` names under `/git/`, or undefined for anything else: a
 * percent escape, an empty segment, a name GitHub wouldn't give, or an endpoint the proxy doesn't
 * serve.
 */
export function parseGitPath(pathname: string): GitPath | undefined {
	if (!pathname.startsWith("/git/") || pathname.includes("%")) return undefined;
	let [owner, repository, ...rest] = pathname.slice("/git/".length).split("/");
	if (!owner || !repository || !OWNER.test(owner)) return undefined;
	let endpoint = GIT_ENDPOINTS.find(known => known === rest.join("/"));
	if (!endpoint) return undefined;
	let name = repository.endsWith(".git") ? repository.slice(0, -".git".length) : repository;
	if (!NAME.test(name) || name === "." || name === "..") return undefined;
	return { owner, name, endpoint };
}

/** Whether `path` names the repository `fullName` (`owner/name`), as GitHub compares them. */
export function namesRepository(path: Pick<GitPath, "owner" | "name">, fullName: string): boolean {
	return `${path.owner}/${path.name}`.toLowerCase() === fullName.toLowerCase();
}
