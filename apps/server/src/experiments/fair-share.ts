/**
 * How many launches one person may have at once from the line, on any machine, their own included.
 * None unless the operator sets them. Turns decide who goes next whatever they are.
 */
export type Caps = {
	/** Planners; none unless set. */
	planners?: number;
	/** Builds and investigations together; none unless set. */
	runs?: number;
};

/** No cap: turns alone decide who goes next. */
export const DEFAULT_CAPS: Caps = {};

/** Whether `count` more launches of a kind keep a person under `cap`; always with none. */
export function under(cap: number | undefined, count: number) {
	return cap === undefined || count < cap;
}

/** One admission: the person's turn before it and the one it gave them. */
export type Turn = { before: number; after: number };

/**
 * Whose turn it is on the machines that take people's work: the line every machine takes from, or
 * one machine's own builds. Each admission is numbered, and of the people waiting, the one served
 * longest ago goes next.
 */
export class Turns {
	#count = 0;
	#last = new Map<string, number>();
	/** When `user` was last served, as an admission number; -1 for never. */
	last(user: string) {
		return this.#last.get(user) ?? -1;
	}
	/** `user` was served now: their turn before and after, so a slot given back can undo it. */
	served(user: string): Turn {
		let before = this.last(user);
		this.#last.set(user, ++this.#count);
		return { before, after: this.#count };
	}
	/**
	 * A slot given back before its work started: `user`'s turn is what it was before, unless they
	 * were served again since.
	 */
	undo(user: string, turn: Turn) {
		if (this.last(user) !== turn.after) return;
		if (turn.before < 0) this.#last.delete(user);
		else this.#last.set(user, turn.before);
	}
}

/**
 * The order a line is served in: everyone's work in turn, whoever owns the machine, the person
 * served longest ago first (one never served before anyone served, then whoever has waited
 * longest), each person's own work in line order. With one person waiting it is the line itself.
 */
export function fairOrder<T>(
	line: readonly T[],
	last: (user: string) => number,
	userOf: (entry: T) => string,
): T[] {
	let order: T[] = [];
	let people = new Map<string, T[]>();
	for (let entry of line) {
		let user = userOf(entry);
		let theirs = people.get(user) ?? [];
		theirs.push(entry);
		people.set(user, theirs);
	}
	// Turns taken in this order count after every real one.
	let turns = new Map([...people.keys()].map(user => [user, last(user)]));
	let clock = Math.max(0, ...turns.values());
	let first = (user: string) => line.indexOf(people.get(user)![0]!);
	while (people.size) {
		let next = [...people.keys()].reduce((found, user) =>
			turns.get(user)! < turns.get(found)!
				|| turns.get(user) === turns.get(found) && first(user) < first(found)
				? user
				: found
		);
		let theirs = people.get(next)!;
		order.push(theirs.shift()!);
		if (!theirs.length) people.delete(next);
		turns.set(next, ++clock);
	}
	return order;
}
