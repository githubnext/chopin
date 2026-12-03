/**
 * How many launches one person may have at once on machines that aren't their own: a teammate's
 * shared machine, or the pool. None unless the operator sets them; a machine's owner is never held
 * to them on their own machine. Turns decide who goes next whatever they are.
 */
export type Caps = {
	/** Planners whose host is a machine that isn't the person's own; none unless set. */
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
 * Whose turn it is on a group of machines that take several people's work: one shared machine, or
 * every pool machine together. Each admission is numbered, and of the people waiting, the one
 * served longest ago goes next.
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
 * The order a machine's line is served in: its owner's work first, in line order, then everyone
 * else's in turn, the person served longest ago first (one never served before anyone served,
 * then whoever has waited longest), each person's own work in line order. With one person waiting
 * it is the line itself.
 */
export function fairOrder<T>(
	line: readonly T[],
	owner: string | undefined,
	last: (user: string) => number,
	userOf: (entry: T) => string,
): T[] {
	let order = line.filter(entry => userOf(entry) === owner);
	let people = new Map<string, T[]>();
	for (let entry of line) {
		let user = userOf(entry);
		if (user === owner) continue;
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

/**
 * Which of a line's work starts now, in `order`, into `free` slots: its owner's always, anyone
 * else's while `room` says they have room under their cap, counting what this pass starts for
 * them.
 */
export function admit<T extends { user: string }>(
	order: readonly T[],
	owner: string | undefined,
	free: number,
	room: (user: string, starting: number) => boolean,
): T[] {
	let started: T[] = [];
	let counts = new Map<string, number>();
	for (let entry of order) {
		if (started.length >= free) break;
		let starting = counts.get(entry.user) ?? 0;
		if (entry.user !== owner && !room(entry.user, starting)) continue;
		started.push(entry);
		counts.set(entry.user, starting + 1);
	}
	return started;
}
