/** The OSes a pool's runners run. */
export type RunnerOs = "linux" | "windows";

/**
 * The sizes a pool's runners of each OS may be made at, as counts of cores at `GB_PER_CORE` of
 * memory each. An operator picks one per OS; Windows needs at least 4.
 */
export const RUNNER_CORES = Object.freeze({
	linux: Object.freeze([2, 4, 8, 16, 32]),
	windows: Object.freeze([4, 8, 16, 32]),
}) satisfies Readonly<Record<RunnerOs, readonly number[]>>;

export const GB_PER_CORE = 4;

/** Whether `cores` is a size a runner of `os` may be made at. */
export function isRunnerCores(os: RunnerOs, cores: number): boolean {
	return (RUNNER_CORES[os] as readonly number[]).includes(cores);
}
