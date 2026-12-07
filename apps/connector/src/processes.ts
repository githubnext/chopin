import { execFile } from "node:child_process";
import { readdir, readlink, realpath } from "node:fs/promises";
import { sep } from "node:path";
import { promisify } from "node:util";

/** Maximum signed 32-bit process group id whose negation fits in `pid_t` without overflow. */
const MAX_PROCESS_GROUP_ID = 0x7fff_ffff;

/**
 * Signals POSIX process group `pgid` via `process.kill(-pgid, signal)`.
 *
 * Refuses any `pgid` that is not a positive signed 32-bit integer greater than 1 (or equals this
 * process's own PID), so `-pgid` can never address process group `0` (the caller's process group),
 * `-1` (every process this user may signal), a positive single PID, or wrap in 32-bit `pid_t`.
 *
 * Returns `true` when `process.kill` succeeded, `false` when `pgid` is rejected or `ESRCH` reports
 * no process left in the group, and rethrows any other `process.kill` error.
 */
export function signalProcessGroup(
	pgid: number | undefined,
	signal: NodeJS.Signals | 0,
): boolean {
	if (
		typeof pgid !== "number"
		|| !Number.isInteger(pgid)
		|| pgid <= 1
		|| pgid > MAX_PROCESS_GROUP_ID
		|| pgid === process.pid
	) {
		return false;
	}
	try {
		process.kill(-pgid, signal);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
		throw error;
	}
}

/**
 * Processes whose working directory is inside `directory`. An agent's tools often start servers in
 * their own process group (`vite &`), and those are reparented once the tool's shell exits, so
 * neither the agent's group nor its process tree still reaches them. The run's worktree does.
 * Only processes without a controlling terminal count.
 */
export async function processesIn(directory: string): Promise<number[]> {
	// lsof reports resolved paths (macOS temp directories live under /private).
	directory = await realpath(directory).catch(() => directory);
	let inside = (path: string) => path === directory || path.startsWith(directory + sep);
	let found: number[] = [];
	if (process.platform === "linux") {
		for (let entry of await readdir("/proc").catch(() => [])) {
			if (!/^\d+$/.test(entry)) continue;
			let cwd = await readlink(`/proc/${entry}/cwd`).catch(() => "");
			if (cwd && inside(cwd)) found.push(Number(entry));
		}
	} else {
		// lsof exits non-zero when some processes can't be inspected; its output is still complete.
		let { stdout } = await promisify(execFile)("lsof", ["-a", "-d", "cwd", "-F", "pn"], {
			maxBuffer: 16 * 1024 * 1024,
		}).catch((error: { stdout?: string }) => ({ stdout: error.stdout ?? "" }));
		let pid = 0;
		for (let line of stdout.split("\n")) {
			if (line.startsWith("p")) pid = Number(line.slice(1));
			else if (line.startsWith("n") && pid && inside(line.slice(1))) found.push(pid);
		}
	}
	let pids = [...new Set(found)].filter(pid => pid !== process.pid);
	if (!pids.length) return [];
	// The agent runs in its own session, so what it starts has no terminal. A person's shell that
	// opened the worktree to inspect it does, and is left alone.
	let { stdout: ttys } = await promisify(execFile)("ps", ["-o", "pid=,tty=", "-p", pids.join(",")])
		.catch((error: { stdout?: string }) => ({ stdout: error.stdout ?? "" }));
	return ttys.split("\n").flatMap(line => {
		let [pid, tty] = line.trim().split(/\s+/);
		return pid && (tty === "?" || tty === "??") ? [Number(pid)] : [];
	});
}
