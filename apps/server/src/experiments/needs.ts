import { CAPABILITY_LABEL, DOCUMENT_NEEDS_MAX } from "@chopin/protocol/connector";
import { osLabels } from "../storage/model";
import { fail } from "./service";

import type { RunnerOs } from "@chopin/protocol/pool-size";
import type { ChannelRecord } from "../storage/model";
import type { ChannelStore } from "../storage/port";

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

/** The OS a pool launch of a document with `needs` runs: Windows where they ask, else Linux. */
export function osOf(
	needs: readonly string[] | undefined,
	defaults = POOL_DEFAULT_NEEDS,
): RunnerOs {
	return poolNeeds(needs, defaults).includes("os:windows") ? "windows" : "linux";
}

/** A document's needs with its OS named as `os`. Every other label is kept. */
export function withOs(needs: readonly string[], os: RunnerOs): string[] {
	return [...needs.filter(value => !value.startsWith("os:")), `os:${os}`];
}

/**
 * The needs a document whose OS is fixed takes when `asked` replaces its `needs`: every label asked
 * for, with its own `os:` labels. A list that names no OS keeps its own; one that names the OS it
 * runs on (the pool's `defaults` counted) changes nothing of it. Undefined where `asked` names
 * another OS, which only a new Planner can run on.
 */
export function fixedNeeds(
	needs: readonly string[] | undefined,
	asked: readonly string[],
	defaults = POOL_DEFAULT_NEEDS,
): string[] | undefined {
	let own = osLabels(needs);
	let named = osLabels(asked);
	if (!named.length) return [...asked, ...own];
	let key = (labels: readonly string[]) =>
		osLabels(poolNeeds(labels, defaults)).toSorted().join(",");
	if (key(named) !== key(own)) return undefined;
	let others = asked.filter(value => !value.startsWith("os:"));
	return named.toSorted().join(",") === own.toSorted().join(",") ? [...asked] : [...others, ...own];
}

/** Why a document's OS can't change: what its Planner runs on, and where the other OS is found. */
export function osFixedMessage(os: RunnerOs): string {
	let [runs, other] = os === "windows" ? ["Windows", "Linux"] : ["Linux", "Windows"];
	return `This Planner runs on ${runs}. To use ${other}, start a new Planner.`;
}

/** What became of a document's needs: set as asked, or refused where they would change its OS. */
export type NeedsOutcome =
	| { kind: "set"; channel: ChannelRecord; changed: boolean }
	| { kind: "os-fixed"; message: string };

/**
 * Replaces what `channel` needs by what was `asked`, checked (`checkedNeeds`), as every way of
 * setting a document's needs does: once its OS is fixed, with its own OS (`fixedNeeds`), and
 * refused, `os-fixed`, where `asked` names another. One whose OS was fixed after it was read is
 * asked again as it is now, so storage, which refuses that change itself, always has the last word.
 */
export async function setDocumentNeeds(
	channels: Pick<ChannelStore, "setNeeds">,
	channel: ChannelRecord,
	asked: readonly string[],
	defaults = POOL_DEFAULT_NEEDS,
): Promise<NeedsOutcome> {
	let needs = checkedNeeds(asked);
	let wanted = channel.osFixed ? fixedNeeds(channel.needs, needs, defaults) : needs;
	if (!wanted) return { kind: "os-fixed", message: osFixedMessage(osOf(channel.needs, defaults)) };
	let saved = await channels.setNeeds({ id: channel.id, needs: checkedNeeds(wanted) });
	if (saved.refused) return setDocumentNeeds(channels, saved.channel, asked, defaults);
	return { kind: "set", channel: saved.channel, changed: saved.changed };
}
