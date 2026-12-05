/**
 * How many leading blocks a callout keeps in view while it is closed: 0 keeps only its title, and
 * none (a callout with no `fold`) never folds.
 *
 * Node state rather than a callout property, so it collaborates and serializes like the callout's
 * title without changing the node class. It says what `fold` says, and null stands for no `fold`.
 */

import { createState } from "lexical";

import { MAX_CALLOUT_FOLD } from "../limits";

export const calloutFoldState = createState("plan-fold", {
	parse: (value: unknown): number | null =>
		Number.isInteger(value) && (value as number) >= 0 && (value as number) <= MAX_CALLOUT_FOLD
			? value as number
			: null,
});
