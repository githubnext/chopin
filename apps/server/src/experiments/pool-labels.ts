import { defaultLimits, MIB_PER_GIB } from "@chopin/protocol/connector";
import { GB_PER_CORE, isRunnerCores, RUNNER_CORES } from "@chopin/protocol/pool-size";

import type { Limits } from "@chopin/protocol/connector";
import type { RunnerOs } from "@chopin/protocol/pool-size";

/**
 * What a pool machine is, by the capability labels its connector reports: the one OS a pool runs
 * that it runs (`os:linux` or `os:windows`) and the one size on that OS's ladder it was made at
 * (`size:<cores>`, `RUNNER_CORES`). The scheduler places by these, the pool's demand counts by them,
 * and a pool machine's pairing and every connection of it are refused without them, all reading
 * them here.
 */
export type PoolLabels = { os: RunnerOs; cores: number };

/** Each OS a pool runs, by the name a person reads. */
const OS_NAMES: Readonly<Record<RunnerOs, string>> = { linux: "Linux", windows: "Windows" };

/** The size label a pool machine made at `cores` reports. */
export function sizeLabel(cores: number): string {
	return `size:${cores}`;
}

/**
 * A pool machine's OS and size from its capability labels, or why they don't say it: no OS, or more
 * than one, or one no pool runs; no size, or more than one, or one off its OS's ladder.
 */
export function poolLabels(
	capabilities: readonly string[] | undefined,
): { ok: true; labels: PoolLabels } | { ok: false; problem: string } {
	let said = capabilities ?? [];
	let oses = said.filter(value => value.startsWith("os:"));
	let sizes = said.filter(value => value.startsWith("size:"));
	if (oses.length !== 1) {
		return {
			ok: false,
			problem: `A pool machine says its OS once, as os:linux or os:windows; it said ${
				oses.length ? oses.join(" and ") : "none"
			}.`,
		};
	}
	let os = oses[0]!.slice("os:".length) as RunnerOs;
	if (!Object.hasOwn(OS_NAMES, os)) {
		return { ok: false, problem: `A pool runs Linux and Windows machines, not ${oses[0]}.` };
	}
	let ladder = RUNNER_CORES[os].join(", ");
	if (sizes.length !== 1) {
		return {
			ok: false,
			problem: `A pool machine says once the size it was made at, as size:<cores> (${ladder} for `
				+ `${OS_NAMES[os]}); it said ${sizes.length ? sizes.join(" and ") : "none"}.`,
		};
	}
	// Only as the scheduler matches it, `size:8`: never `size:08`, `size:8.0` or `size:0x8`.
	let cores = Number(sizes[0]!.slice("size:".length));
	if (sizes[0] !== sizeLabel(cores) || !isRunnerCores(os, cores)) {
		return {
			ok: false,
			problem: `${sizes[0]} isn't a size a ${OS_NAMES[os]} pool machine is made at: ${ladder}.`,
		};
	}
	return { ok: true, labels: { os, cores } };
}

/** Whether a pool machine reporting `capabilities` is one of `os` made at `cores`. */
export function madeAt(capabilities: readonly string[] | undefined, os: RunnerOs, cores: number) {
	let found = poolLabels(capabilities);
	return found.ok && found.labels.os === os && found.labels.cores === cores;
}

/**
 * The limits a pool machine's agents run under: those of the size it was made at, as its own host's
 * defaults would be on a host of exactly that size (`cores` CPUs and `GB_PER_CORE` GiB of memory
 * each), whatever host it landed on. A VM of more memory than its size, as one the instance mix
 * makes when the size's own is out of capacity, gets no more, so every runner of a size gets the
 * same. Its connector holds them to its host's range, as any limits it is told. None where its
 * labels don't say its size.
 */
export function poolLimits(capabilities: readonly string[] | undefined): Limits | undefined {
	let found = poolLabels(capabilities);
	if (!found.ok) return undefined;
	let { cores } = found.labels;
	return defaultLimits({ processors: cores, memoryMib: cores * GB_PER_CORE * MIB_PER_GIB });
}

/**
 * The pool image a pool machine was made from, as its one `image:<name>` label says, such as
 * `image:2026.1205.1345`: a repository's bases are built and used per OS and image. None where it
 * says none, or more than one. A machine label only: no document needs it.
 */
export function poolImage(capabilities: readonly string[] | undefined): string | undefined {
	let images = (capabilities ?? []).filter(value => value.startsWith("image:"));
	return images.length === 1 ? images[0]!.slice("image:".length) : undefined;
}
