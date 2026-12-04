import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * The commit the fake GitHub says heads octo-org/score's main: the one `fixtureCheckout` makes, the
 * same every time, so work the line starts from GitHub's head is in a test's own checkout.
 */
export const FIXTURE_HEAD = "a80936cac7973cff5a09689081338f72e6ca1747";

/** A checkout of octo-org/score in `root` at `FIXTURE_HEAD`. */
export async function fixtureCheckout(root: string) {
	let git = (...args: string[]) =>
		execFileSync("git", ["-C", root, ...args], {
			stdio: "pipe",
			env: {
				...process.env,
				GIT_CONFIG_GLOBAL: "/dev/null",
				GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
				GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
			},
		});
	git("init");
	git("config", "user.name", "Fixture");
	git("config", "user.email", "fixture@example.test");
	git("config", "commit.gpgsign", "false");
	git("remote", "add", "origin", "https://github.com/octo-org/score.git");
	await writeFile(join(root, "sample.txt"), "sample");
	git("add", ".");
	git("commit", "-m", "fixture");
	let head = String(git("rev-parse", "HEAD")).trim();
	if (head !== FIXTURE_HEAD) {
		throw new Error(`the fixture checkout is at ${head}, not ${FIXTURE_HEAD}`);
	}
}
