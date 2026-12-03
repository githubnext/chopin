/**
 * What a launch's session runs, as its own account and with its own git, before the launch's
 * program, when the launch has a repository: what a Linux guest's start does (`PREPARE`). The
 * repository (`CHOPIN_GUEST_REPOSITORY`) is cloned, unless it is there, from the session's read-only
 * view of its source (`CHOPIN_GUEST_SOURCE`), made whole beside it and then put in its place, and
 * its branch made. The host never runs git in a folder a launch writes, nor follows a path there.
 *
 * It is never run on the host: `createWindowsSandbox` writes it to `prepare.cjs` and runs it only
 * through `sessions.exec`, in the launch's session, so the git it runs is the session's, as the
 * launch's account (which `git-host.test.ts` holds this file to).
 */
export const WINDOWS_PREPARE =
	`const { existsSync, mkdirSync, renameSync, rmSync } = require("node:fs");
const { dirname, join } = require("node:path");
const { spawnSync } = require("node:child_process");
const env = process.env;
const repository = env.CHOPIN_GUEST_REPOSITORY;
const source = env.CHOPIN_GUEST_SOURCE;
const git = (...args) => {
	const done = spawnSync("git", args, { stdio: ["ignore", "ignore", "inherit"], windowsHide: true });
	if (done.status !== 0) process.exit(done.status ?? 1);
};
if (!existsSync(join(repository, ".git"))) {
	const part = repository + ".part";
	rmSync(part, { recursive: true, force: true });
	rmSync(repository, { recursive: true, force: true });
	mkdirSync(dirname(repository), { recursive: true });
	git("clone", "-q", "--no-checkout", "--no-hardlinks", ...(env.CHOPIN_GUEST_DISSOCIATE ? ["--reference", source, "--dissociate"] : []), source, part);
	if (env.CHOPIN_GUEST_ORIGIN) git("-C", part, "remote", "set-url", "origin", env.CHOPIN_GUEST_ORIGIN);
	git("-C", part, "checkout", "-q", "--detach", env.CHOPIN_GUEST_COMMIT || "HEAD");
	renameSync(part, repository);
}
if (env.CHOPIN_GUEST_BRANCH) git("-C", repository, "checkout", "-q", "-B", env.CHOPIN_GUEST_BRANCH);
`;
