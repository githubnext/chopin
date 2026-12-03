/**
 * Mounting a long transcript newest first.
 *
 * Opening a document brings a page of its Chat history (the whole of it from a server that sends
 * everything), and rendering hundreds of messages with the document in one commit kept both off
 * the screen for seconds. A transcript that arrives in bulk mounts only its newest rows, the ones a
 * reader sees at the bottom, and the older ones are added above them a chunk at a time after the
 * page has painted, when it is idle. A page of older messages goes above the rows mounted, which
 * stay mounted, and mounts the same way. Rows already mounted are not rendered again for it
 * (`Transcript` keeps its rows while the transcript does not change).
 */

/** Messages mounted with the history: more than a tall pane shows. */
export const FIRST_MESSAGES = 30;
/**
 * Messages added above them in each later step. Each step costs the layout of what it adds, about
 * 2 ms a message beside a large document, so a step stays well under what a click waits on.
 */
export const STEP_MESSAGES = 60;
/** How long a step waits for the page to be idle before it runs anyway. */
export const IDLE_WAIT_MS = 500;

/**
 * The index of the first row to mount so that the rows from it on hold at least `messages`
 * messages, given how many each row holds. Whole rows only: a row is never split.
 */
export function newestRows(sizes: readonly number[], messages: number): number {
	let held = 0;
	for (let index = sizes.length - 1; index >= 0; index--) {
		held += sizes[index]!;
		if (held >= messages) return index;
	}
	return 0;
}

/** The first row to mount in the next step, from the first mounted now. */
export function earlierRows(sizes: readonly number[], from: number): number {
	return newestRows(sizes.slice(0, from), STEP_MESSAGES);
}

/** More arrived than a live message brings: a history, a reconnect's or another document's. */
export function arrivedInBulk(entering: number): boolean {
	return entering > FIRST_MESSAGES;
}

/** Where in `atoms` the last of those `held` before is, or -1 where none is still there. */
export function lastHeld(atoms: readonly string[], held: ReadonlySet<string>): number {
	for (let index = atoms.length - 1; index >= 0; index--) {
		if (held.has(atoms[index]!)) return index;
	}
	return -1;
}

/**
 * How much of what is new arrived `above` everything held, as a page of older messages does, and how
 * much `after` the last of it, as a message said since does, or a history's newest after a reconnect.
 * One render may bring both (a page and a live message together). Where nothing held is still there
 * (another document's transcript) everything new is after. One between held ones is neither.
 */
export function arrivals(
	atoms: readonly string[],
	held: ReadonlySet<string>,
	entering: ReadonlySet<string>,
): { above: number; after: number } {
	let last = lastHeld(atoms, held);
	if (last < 0) return { above: 0, after: entering.size };
	let first = atoms.findIndex(atom => held.has(atom));
	let above = 0;
	let after = 0;
	atoms.forEach((atom, index) => {
		if (!entering.has(atom)) return;
		if (index < first) above++;
		else if (index > last) after++;
	});
	return { above, after };
}

/** The row that holds `anchor` now, or `fallback` where none does. */
export function rowHolding(
	rows: readonly (readonly string[])[],
	anchor: string | undefined,
	fallback: number,
): number {
	let at = anchor === undefined ? -1 : rows.findIndex(row => row.includes(anchor));
	return at >= 0 ? at : Math.min(fallback, rows.length);
}
