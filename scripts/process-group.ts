/** Maximum signed 32-bit process group id whose negation fits in `pid_t` without overflow. */
export const MAX_PROCESS_GROUP_ID = 0x7fff_ffff;

/** Optional dependency overrides for unit testing without signaling OS processes. */
export type SignalProcessGroupDeps = {
	kill?: (pid: number, signal?: NodeJS.Signals | number) => boolean | void;
	selfPid?: number;
};

/**
 * Whether `pgid` can safely be negated and passed to POSIX `process.kill(-pgid, signal)`.
 *
 * Refuses anything other than an integer in `[2, 0x7fff_ffff]` distinct from `selfPid`, so
 * `-pgid` can never address process group `0` (the caller's process group), `-1` (every process
 * the current user can signal), a positive single PID, or wrap in signed 32-bit `pid_t`.
 */
export function isSafeProcessGroupId(
	pgid: number | undefined,
	selfPid: number = process.pid,
): pgid is number {
	return (
		typeof pgid === "number"
		&& Number.isInteger(pgid)
		&& pgid > 1
		&& pgid <= MAX_PROCESS_GROUP_ID
		&& pgid !== selfPid
	);
}

/**
 * Signals POSIX process group `pgid` via `process.kill(-pgid, signal)`.
 *
 * Returns `true` when signaling succeeded, `false` when `pgid` is rejected by
 * {@link isSafeProcessGroupId} or `ESRCH` reports no process left in the group, and rethrows any
 * other error.
 */
export function signalProcessGroup(
	pgid: number | undefined,
	signal: NodeJS.Signals | 0,
	deps?: SignalProcessGroupDeps,
): boolean {
	let selfPid = deps?.selfPid ?? process.pid;
	if (!isSafeProcessGroupId(pgid, selfPid)) return false;
	try {
		if (deps?.kill) deps.kill(-pgid, signal);
		else process.kill(-pgid, signal);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
		throw error;
	}
}
