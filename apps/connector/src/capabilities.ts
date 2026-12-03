/**
 * What a machine has that a launch may need (`os:linux`, `arch:x64`, `tool:verus`): its labels, which
 * Chopin matches against a document's needs before it places a guest or pool launch there. The
 * connector names its OS and architecture itself; its owner or operator adds the rest with
 * `chopin connect --capability <label>`.
 */

import { CAPABILITY_LABEL, MACHINE_CAPABILITIES_MAX } from "@chopin/protocol/connector";

/** The labels the connector adds itself: its OS and architecture, where it runs agents. */
export function ownCapabilities(
	platform: NodeJS.Platform = process.platform,
	arch: string = process.arch,
): string[] {
	let os = platform === "linux" ? "linux" : platform === "win32" ? "windows" : undefined;
	return [...os ? [`os:${os}`] : [], `arch:${arch}`];
}

/** Refuses a `--capability` that isn't a label, naming what one looks like. */
export function checkCapabilities(given: string[]) {
	for (let label of given) {
		if (!CAPABILITY_LABEL.test(label)) {
			throw new Error(
				`--capability takes a label like tool:verus: a kind and a value, each of lowercase letters, `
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
