import { CAPABILITY_LABEL, DOCUMENT_NEEDS_MAX } from "@chopin/protocol/connector";
import { fail } from "./service";

/** The OS a pool launch needs when its document names none: `POOL_DEFAULT_NEEDS`'s. */
export const POOL_DEFAULT_NEEDS = ["os:linux"];

/**
 * The labels a person asked a document to need, checked: each a capability label, once each, at
 * most `DOCUMENT_NEEDS_MAX`, in the order given. Anything else is refused with `invalid-needs`.
 */
export function checkedNeeds(asked: readonly string[]): string[] {
	let needs = [...new Set(asked.map(value => value.trim()))];
	if (needs.length > DOCUMENT_NEEDS_MAX || needs.some(value => !CAPABILITY_LABEL.test(value))) {
		fail(
			"invalid-needs",
			`A document needs at most ${DOCUMENT_NEEDS_MAX} labels, each like os:windows or tool:verus.`,
		);
	}
	return needs;
}

/**
 * What a launch of a document with `needs` needs of a pool machine: its needs, and the pool's
 * default ones for each kind of label (such as `os:`) it names none of.
 */
export function poolNeeds(needs: readonly string[] = [], defaults = POOL_DEFAULT_NEEDS): string[] {
	let kinds = new Set(needs.map(value => value.slice(0, value.indexOf(":"))));
	return [
		...needs,
		...defaults.filter(value => !kinds.has(value.slice(0, value.indexOf(":")))),
	];
}

/** The labels of `needs` a machine with `capabilities` lacks; none when it covers them all. */
export function lacking(capabilities: readonly string[] | undefined, needs: readonly string[]) {
	let has = new Set(capabilities ?? []);
	return needs.filter(value => !has.has(value));
}

/**
 * A document's needs with its OS set to `os`: Windows asks for `os:windows`; Linux, the pool's
 * default, asks for no OS, so a person's own machine of any OS still takes it. Every other label
 * is kept.
 */
export function withOs(needs: readonly string[], os: "linux" | "windows"): string[] {
	let others = needs.filter(value => !value.startsWith("os:"));
	return os === "windows" ? [...others, "os:windows"] : others;
}
