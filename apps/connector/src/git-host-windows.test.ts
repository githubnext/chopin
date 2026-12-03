import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitSync } from "./git-host";

/**
 * A guest launch's host git on Windows, where Git for Windows keeps a system configuration beside
 * its install (which names Git Credential Manager) and once read `%PROGRAMDATA%\Git\config` too.
 * Writing those takes an administrator, which GitHub's Windows runners are: CI turns it on, and it
 * puts back what was there.
 */
test.skipIf(process.platform !== "win32" || !process.env.CHOPIN_TEST_WINDOWS_ADMIN)(
	"a guest launch's host git reads none of the owner's configuration, nor the machine's, on Windows",
	() => {
		let home = mkdtempSync(join(tmpdir(), "chopin-owner-"));
		let programData = join(process.env.ProgramData ?? "C:\\ProgramData", "Git");
		let programDataConfig = join(programData, "config");
		let before = existsSync(programDataConfig) ? readFileSync(programDataConfig) : undefined;
		let git = (args: string[]) =>
			spawnSync("git", args, { encoding: "utf8", windowsHide: true, cwd: home });
		try {
			// The owner's own, the install's, and ProgramData's.
			writeFileSync(join(home, ".gitconfig"), "[chopin]\n\towner = global\n");
			expect(git(["config", "--system", "--add", "chopin.machine", "system"]).status).toBe(0);
			mkdirSync(programData, { recursive: true });
			writeFileSync(
				programDataConfig,
				`${before ? `${before}\n` : ""}[chopin]\n\tmachine = programdata\n`,
			);
			// And a `git -c` the connector's own environment passed down, as git exports one to what it runs.
			let env = {
				...process.env,
				HOME: home,
				USERPROFILE: home,
				GIT_CONFIG_PARAMETERS: "'chopin.passed'='down'",
			};
			// As the owner's own git reads them, which shows each is where Git looks.
			let owner = spawnSync("git", ["config", "--list", "--show-origin"], {
				encoding: "utf8",
				windowsHide: true,
				cwd: home,
				env,
			}).stdout;
			expect(owner).toContain("chopin.owner=global");
			expect(owner).toContain("chopin.machine=system");
			expect(owner).toContain("chopin.passed=down");
			// A guest's: none of them.
			let guest = gitSync(["config", "--list", "--show-origin"], { alone: true, env, cwd: home });
			expect(guest.status).toBe(0);
			expect(guest.stdout).not.toContain("chopin.");
			expect(guest.stdout).not.toMatch(/credential\.helper=\S/);
		} finally {
			git(["config", "--system", "--unset-all", "chopin.machine"]);
			if (before === undefined) rmSync(programDataConfig, { force: true });
			else writeFileSync(programDataConfig, before);
			rmSync(home, { recursive: true, force: true });
		}
	},
);
