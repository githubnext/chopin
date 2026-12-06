/**
 * What a machine has that a launch may need (`os:linux`, `arch:x64`, `tool:cuda`): its labels, which
 * Chopin matches against a document's needs before it places a guest or pool launch there. The
 * connector names its OS and architecture itself; its owner or operator adds the rest with
 * `chopin connect --capability <label>`.
 */

import { CAPABILITY_LABEL, MACHINE_CAPABILITIES_MAX } from "@chopin/protocol/connector";

export function connectorOs(platform: NodeJS.Platform = process.platform) {
	return platform === "linux" ? "linux" : platform === "win32" ? "windows" : undefined;
}

/** The labels the connector adds itself: its OS and architecture, where it runs agents. */
export function ownCapabilities(
	platform: NodeJS.Platform = process.platform,
	arch: string = process.arch,
): string[] {
	let os = connectorOs(platform);
	return [...os ? [`os:${os}`] : [], `arch:${arch}`];
}

/** Refuses a `--capability` that isn't a label, naming what one looks like. */
export function checkCapabilities(given: string[]) {
	for (let label of given) {
		if (!CAPABILITY_LABEL.test(label)) {
			throw new Error(
				`--capability takes a label like tool:cuda: a kind and a value, each of lowercase letters, `
					+ `digits, ".", "_" and "-"; not "${label}".`,
			);
		}
		if (label.startsWith("os:") || label.startsWith("arch:")) {
			throw new Error(
				`--capability can't set ${label}; chopin names this machine's OS and architecture.`,
			);
		}
	}
	if (new Set([...given, ...ownCapabilities()]).size > MACHINE_CAPABILITIES_MAX) {
		throw new Error(
			`A machine has at most ${MACHINE_CAPABILITIES_MAX} capabilities, its OS and architecture included.`,
		);
	}
	return given;
}

/** Every label the machine reports: its own, then the ones given, each once. */
export function machineCapabilities(
	given: string[] = [],
	platform: NodeJS.Platform = process.platform,
	arch: string = process.arch,
): string[] {
	return [...new Set([...ownCapabilities(platform, arch), ...given])];
}

/** A pool machine's size: the cores of the pool-wide preset it was made for, as `size:<cores>`. */
const SIZE_LABEL = /^size:[1-9][0-9]*$/;

/** The cores a pool machine's one `size:<cores>` label names, or none without exactly one. */
export function poolSize(given: string[]) {
	let sizes = given.filter(label => SIZE_LABEL.test(label));
	return sizes.length === 1 ? Number(sizes[0]!.slice("size:".length)) : undefined;
}

/**
 * Refuses a pool machine whose capabilities don't name exactly one size (`size:<cores>`): Chopin
 * leases a spare to a document by the pool's current size, so a pool machine without one, or with
 * two, could take a lease it wasn't made for, or none.
 */
export function checkPoolSize(given: string[]) {
	let sizes = given.filter(label => label.startsWith("size:"));
	if (sizes.length !== 1 || !SIZE_LABEL.test(sizes[0]!)) {
		throw new Error(
			`A pool machine names the size it was made for with exactly one --capability size:<cores>, `
				+ `such as size:8; ${
					sizes.length ? `it was given ${sizes.join(", ")}` : "it was given none"
				}.`,
		);
	}
	return given;
}
