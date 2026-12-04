import { homedir } from "node:os";

/**
 * This user's home folder: HOME on Linux and macOS, as this process's environment says it now, else
 * the operating system's answer, as on Windows. Bun reads HOME for `homedir()` once, as it starts,
 * so a HOME set since (the test preload's, on macOS) would be missed. Every per-user place Chopin
 * derives starts here, and nothing else reads `homedir()`.
 *
 * Its twin, apps/connector/src/home.ts, is the same line for line but this comment;
 * service-hosts.test.ts holds the two to it.
 */
export function userHome() {
	return (process.platform !== "win32" && process.env.HOME) || homedir();
}
