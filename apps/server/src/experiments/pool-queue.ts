import { DEFAULT_CAPS, fairOrder, Turns, under } from "./fair-share";
import type { Caps, Turn } from "./fair-share";

/** A Planner, or a build or investigation (a run), waiting in the line for a machine, or on one. */
export type PoolItem = {
	/** A run's id, or `planner:<documentId>` for a document's Planner. */
	id: string;
	kind: "planner" | "run";
	/** Whom it runs for. */
	userId: string;
	documentId: string;
	repositoryId: string;
	/** When it was asked for, in milliseconds. */
	at: number;
	/** The capability labels its document needs of a machine (a pool machine adds its default OS). */
	needs: string[];
	/** The machine holding this Planner's disk, if one does. */
	affinity?: string;
	/** It runs alone on its machine, as an investigation does. */
	alone?: true;
};

export type PoolMachines = {
	/** Whether a machine has room for `item` beside `admitted` already there. */
	room(machineId: string, item: PoolItem, admitted: readonly PoolItem[]): boolean;
	/** Whether a machine is connected and takes new work (it isn't draining). */
	live(machineId: string): boolean;
	/**
	 * Whether a machine may take `item` at all: it has every capability the item needs, and the rules
	 * of whose work may run where let it.
	 */
	takes(machineId: string, item: PoolItem): boolean;
};

/** The id of a document's Planner as a pool item. */
export function plannerItem(documentId: string) {
	return `planner:${documentId}`;
}

/**
 * Every machine's work in one line, the pool's and each person's, which the server keeps in memory
 * and rebuilds as it starts from what it stored. An item is bound to a machine only once that
 * machine admits it. Each
 * kind is served in turn by person, the one served longest ago first, each while they run fewer of
 * that kind than their cap, and each person's own items oldest first: a newer one never takes their
 * cap while their older one waits for a machine that can serve it. A machine admits only what fits
 * the room it reports and may take (`takes`), and leaves a Planner whose disk
 * another live machine with room holds for that machine.
 */
export class PoolQueue {
	#waiting: PoolItem[] = [];
	/** Each admitted item, its machine, and the turn admitting it gave its person, if it took one. */
	#admitted = new Map<string, { item: PoolItem; machineId: string; turn?: Turn }>();
	#turns = { planner: new Turns(), run: new Turns() };

	constructor(
		private machines: PoolMachines,
		/** The caps of one person: the operator's for them, else the server's. */
		private caps: (userId: string) => Caps = () => DEFAULT_CAPS,
	) {}

	/**
	 * Put an item in line by when it was asked for, after those asked for at the same time: one
	 * asked for again, such as one whose machine was lost, goes ahead of everything asked for after
	 * it, and with `again`, of what was asked for at the same time too, which it was ahead of. Nothing
	 * changes for an item already in line or admitted.
	 */
	enqueue(item: PoolItem, again = false): { position: number | undefined } {
		if (!this.#admitted.has(item.id) && !this.#waiting.some(value => value.id === item.id)) {
			let after = this.#waiting.findIndex(value =>
				again ? value.at >= item.at : value.at > item.at
			);
			if (after < 0) this.#waiting.push(item);
			else this.#waiting.splice(after, 0, item);
		}
		return { position: this.position(item.id) };
	}

	/**
	 * Bind an item to the pool machine it already runs on, as a starting server finds it there: it
	 * counts against its person's cap and the machine's room, and takes no turn.
	 */
	adopt(item: PoolItem, machineId: string) {
		this.#waiting = this.#waiting.filter(value => value.id !== item.id);
		if (this.#admitted.get(item.id)?.machineId === machineId) return;
		this.#admitted.set(item.id, { item, machineId });
	}

	/** An item that waits leaves the line, and one admitted gives back its room. */
	cancel(id: string) {
		this.#waiting = this.#waiting.filter(value => value.id !== id);
		this.#admitted.delete(id);
	}

	/** A launch ended: its person's cap and its machine's room are free again. */
	release(id: string) {
		this.cancel(id);
	}

	/**
	 * An item admitted that turned out not to wait any more, before it started: it leaves, and the
	 * turn admitting it gave its person is given back.
	 */
	unadmit(id: string) {
		let admitted = this.#admitted.get(id);
		if (admitted?.turn) this.#turns[admitted.item.kind].undo(admitted.item.userId, admitted.turn);
		this.cancel(id);
	}

	/** Where a waiting item stands among the items of its kind, from 1; none once admitted. */
	position(id: string): number | undefined {
		let item = this.#waiting.find(value => value.id === id);
		if (!item) return undefined;
		return this.#order(item.kind).indexOf(item) + 1;
	}

	/** The pool machine an item was admitted to, if it was. */
	machineOf(id: string): string | undefined {
		return this.#admitted.get(id)?.machineId;
	}

	/** The items admitted to a pool machine and not yet released, in the order they were. */
	admittedTo(machineId: string): PoolItem[] {
		return [...this.#admitted.values()].filter(value => value.machineId === machineId)
			.map(value => value.item);
	}

	/** Every item admitted and not yet released. */
	admitted(): PoolItem[] {
		return [...this.#admitted.values()].map(value => value.item);
	}

	/** The items that wait, in the order they were asked for. */
	waiting(): PoolItem[] {
		return [...this.#waiting];
	}

	/** How many items of `kind` a person runs on the pool. */
	running(userId: string, kind: PoolItem["kind"]) {
		return [...this.#admitted.values()].filter(value =>
			value.item.userId === userId && value.item.kind === kind
		).length;
	}

	/**
	 * The next item `machineId` can take now, admitted to it, or none: of each kind, in turn by
	 * person, the oldest item of the first person under their cap of the items this machine may take
	 * at all (`takes`), if it has room for it now and no other live machine with room holds its
	 * Planner's disk; and of those the one asked for first. An item it may never take holds no
	 * person's place here.
	 */
	admit(machineId: string): PoolItem | undefined {
		if (!this.machines.live(machineId)) return undefined;
		let here = this.admittedTo(machineId);
		let next = this.#next(
			kind => this.#eligible(this.#order(kind), item => this.machines.takes(machineId, item)),
			item => this.machines.room(machineId, item, here) && !this.#elsewhere(item, machineId),
		);
		if (!next) return undefined;
		this.#waiting = this.#waiting.filter(value => value !== next);
		this.#admitted.set(next.id, {
			item: next,
			machineId,
			turn: this.#turns[next.kind].served(next.userId),
		});
		return next;
	}

	/**
	 * Whether `machineId` would consider `item` were it first in line, as `admit` and `yieldFor` do
	 * (`#eligible`): the machine may take it, and its person runs fewer of its kind than their cap.
	 */
	considers(machineId: string, item: PoolItem): boolean {
		return this.#eligible([item], value => this.machines.takes(machineId, value)).length > 0;
	}

	/** What admission would take next on `machineId` were there room: as `admit` chooses, room aside. */
	nextFor(machineId: string): PoolItem | undefined {
		return this.#next(
			kind => this.#eligible(this.#order(kind), item => this.machines.takes(machineId, item)),
			item => !this.#elsewhere(item, machineId),
		);
	}

	/**
	 * Of `idle`, items admitted to `machineId` that may give their room, the one whose leaving lets
	 * what admission would take next there fit: the oldest of each person's oldest items, in turn,
	 * of a person under their cap, that the machine has every capability for and lacks only room.
	 * None while what comes next fits already, or nothing waiting could start there, or one of
	 * `elsewhere`'s machines could take it now.
	 */
	yieldFor(
		machineId: string,
		idle: readonly PoolItem[],
		elsewhere: readonly string[] = [],
	): PoolItem | undefined {
		let here = this.admittedTo(machineId);
		let next = this.nextFor(machineId);
		if (!next || this.machines.room(machineId, next, here)) return undefined;
		let taken = elsewhere.some(other =>
			other !== machineId && this.machines.live(other) && this.machines.takes(other, next)
			&& this.machines.room(other, next, this.admittedTo(other))
		);
		if (taken) return undefined;
		return idle.find(item =>
			this.machines.room(machineId, next, here.filter(value => value.id !== item.id))
		);
	}

	/**
	 * A pool machine is gone (its connection expired, or it was revoked): every item admitted there
	 * and not released leaves it, with the turn it took, for the caller to put back in line, where
	 * it goes ahead of what was asked for after it, or to report. With `kind`, only the items of that
	 * kind leave, as a machine whose connector stopped loses the builds and investigations that ran
	 * under it while its Planner waits for its next connection.
	 */
	machineLost(machineId: string, kind?: PoolItem["kind"]): PoolItem[] {
		let lost = [...this.#admitted.values()].filter(value =>
			value.machineId === machineId && (kind === undefined || value.item.kind === kind)
		);
		for (let { item, turn } of lost) {
			this.#admitted.delete(item.id);
			if (turn) this.#turns[item.kind].undo(item.userId, turn);
		}
		return lost.map(value => value.item);
	}

	/**
	 * An admitted item goes back in line at its place, with its turn, as when its machine said it
	 * had no room for it after all.
	 */
	requeue(id: string) {
		let admitted = this.#admitted.get(id);
		if (!admitted) return;
		this.#admitted.delete(id);
		if (admitted.turn) this.#turns[admitted.item.kind].undo(admitted.item.userId, admitted.turn);
		this.enqueue(admitted.item, true);
	}

	/**
	 * Every item that waits, in the order admission takes them were every machine able to take any:
	 * of each kind, in turn by person, each person's oldest first while under their cap, and of those
	 * the one asked for first, again and again; then what caps hold back, in the order it would go.
	 */
	admissionOrder(): PoolItem[] {
		let waiting = [...this.#waiting];
		// Turns taken in this replay count after every real one.
		let tick = Number.MAX_SAFE_INTEGER / 2;
		let served = { planner: new Map<string, number>(), run: new Map<string, number>() };
		let more = new Map<string, number>();
		let order: PoolItem[] = [];
		for (;;) {
			let next = this.#next(kind =>
				this.#eligible(
					fairOrder(
						waiting.filter(item => item.kind === kind),
						user => served[kind].get(user) ?? this.#turns[kind].last(user),
						item => item.userId,
					),
					() => true,
					user => more.get(`${kind}\n${user}`) ?? 0,
				)
			);
			if (!next) break;
			order.push(next);
			waiting = waiting.filter(item => item !== next);
			served[next.kind].set(next.userId, ++tick);
			let key = `${next.kind}\n${next.userId}`;
			more.set(key, (more.get(key) ?? 0) + 1);
		}
		return [
			...order,
			...(["planner", "run"] as const).flatMap(kind => this.#order(kind)).filter(
				item => waiting.includes(item),
			),
		];
	}

	/** A document's needs changed: what of it waits needs them from now on, at the same place. */
	renew(documentId: string, needs: readonly string[]) {
		this.#waiting = this.#waiting.map(item =>
			item.documentId === documentId ? { ...item, needs: [...needs] } : item
		);
	}

	/**
	 * The items of a kind that wait, in the order admission takes them: in turn by person, each
	 * person's oldest first; and after all of those, each a cap holds back until one of its person's
	 * ends (only where a cap is set).
	 */
	#order(kind: PoolItem["kind"]) {
		let turns = this.#turns[kind];
		let fair = fairOrder(
			this.#waiting.filter(item => item.kind === kind),
			user => turns.last(user),
			item => item.userId,
		);
		let counted = new Map<string, number>();
		let free = fair.filter(item => {
			let more = counted.get(item.userId) ?? 0;
			let cap = kind === "planner" ? this.caps(item.userId).planners : this.caps(item.userId).runs;
			if (!under(cap, this.running(item.userId, kind) + more)) return false;
			counted.set(item.userId, more + 1);
			return true;
		});
		return [...free, ...fair.filter(item => !free.includes(item))];
	}

	/**
	 * Of `ordered` (one kind's items in the order admission takes them), the ones a machine may
	 * consider now, still in that order: each person's oldest item it may take at all (`takes`), as
	 * their newer ones wait behind it, while that person runs fewer of the kind than their cap (with
	 * `more` of theirs counted as running). What `admit`, `yieldFor` and `admissionOrder` all choose
	 * from.
	 */
	#eligible(
		ordered: readonly PoolItem[],
		takes: (item: PoolItem) => boolean,
		more: (userId: string) => number = () => 0,
	): PoolItem[] {
		let seen = new Set<string>();
		return ordered.filter(item => {
			// An item the machine may never take, such as one whose document runs on another, or that
			// needs another OS, holds no person's place there.
			if (!takes(item)) return false;
			if (seen.has(item.userId)) return false;
			seen.add(item.userId);
			let cap = item.kind === "planner"
				? this.caps(item.userId).planners
				: this.caps(item.userId).runs;
			return under(cap, this.running(item.userId, item.kind) + more(item.userId));
		});
	}

	/**
	 * What admission takes next of the items each kind may consider (`#eligible`): of each kind the
	 * first that `fits`, and of those the one asked for first.
	 */
	#next(
		eligible: (kind: PoolItem["kind"]) => PoolItem[],
		fits: (item: PoolItem) => boolean = () => true,
	): PoolItem | undefined {
		return (["planner", "run"] as const)
			.flatMap(kind => eligible(kind).find(fits) ?? [])
			.reduce<PoolItem | undefined>(
				(first, item) => !first || item.at < first.at ? item : first,
				undefined,
			);
	}

	/** A Planner whose disk is on another live machine with room for it waits for that machine. */
	#elsewhere(item: PoolItem, machineId: string) {
		let other = item.affinity;
		return !!other && other !== machineId && this.machines.live(other)
			&& this.machines.takes(other, item)
			&& this.machines.room(other, item, this.admittedTo(other));
	}
}
