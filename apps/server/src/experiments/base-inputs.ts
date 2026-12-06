/**
 * The lockfiles a repository's setup installs from, by file name, in any folder: a change to one,
 * or to a blueprint (`.atomic/blueprint.yaml`), changes what its base is made from.
 */
export const BASE_LOCKFILES = [
	"bun.lock",
	"bun.lockb",
	"Cargo.lock",
	"composer.lock",
	"flake.lock",
	"Gemfile.lock",
	"go.sum",
	"npm-shrinkwrap.json",
	"package-lock.json",
	"packages.lock.json",
	"Pipfile.lock",
	"pnpm-lock.yaml",
	"poetry.lock",
	"uv.lock",
	"yarn.lock",
];

/** Whether a change to the file at `path` in a repository changes what its base is made from. */
export function changesBase(path: string): boolean {
	let name = path.slice(path.lastIndexOf("/") + 1);
	return path === ".atomic/blueprint.yaml" || path.endsWith("/.atomic/blueprint.yaml")
		|| BASE_LOCKFILES.includes(name);
}
