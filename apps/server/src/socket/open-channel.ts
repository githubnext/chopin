import type { ChannelRecord } from "../storage/model";
import type { StorageAdapter } from "../storage/port";

/** Maximum age of an admitted channel snapshot reused during one socket's open + first `plan:open`. */
export const OPEN_CHANNEL_MAX_AGE_MS = 5_000;

/** Upper bound on per-channel epoch entries kept in memory before LRU eviction fails closed. */
export const MAX_TRACKED_CHANNELS = 10_000;

/**
 * Per-socket one-shot snapshot of the channel row read during `/ws` admission (`admit`),
 * valid only while no channel mutation (`ChannelMutationEpochs`) is in flight or has landed since
 * the read and within `OPEN_CHANNEL_MAX_AGE_MS`. Never shared across sockets.
 */
export type SocketOpenChannel = {
	channel: ChannelRecord;
	epoch: number;
	parentEpoch?: number;
	at: number;
};

/**
 * Bounded monotonic per-channel mutation tracker for this single writer process. Every tracked
 * channel write calls `begin(id)` before touching storage and `end(id)` in `finally`, so opening
 * sockets never carry or reuse a snapshot while a write is in flight or after any write lands.
 * Evicting the oldest entry past `maxEntries` raises a fail-closed floor so evicted ids never
 * match a pre-eviction epoch.
 */
export class ChannelMutationEpochs {
	#epochs = new Map<string, number>();
	#inFlight = new Map<string, number>();
	#evictedFloor = 0;

	constructor(private maxEntries = MAX_TRACKED_CHANNELS) {}

	epoch(channelId: string): number {
		return this.#epochs.get(channelId) ?? this.#evictedFloor;
	}

	busy(channelId: string): boolean {
		return (this.#inFlight.get(channelId) ?? 0) > 0;
	}

	mark(channelId: string): void {
		let next = Math.max(this.epoch(channelId), this.#evictedFloor) + 1;
		this.#epochs.delete(channelId);
		this.#epochs.set(channelId, next);
		while (this.#epochs.size > this.maxEntries) {
			let oldest = this.#epochs.entries().next().value;
			if (!oldest) break;
			this.#epochs.delete(oldest[0]);
			this.#evictedFloor = Math.max(this.#evictedFloor, oldest[1]) + 1;
		}
	}

	begin(channelId: string): void {
		this.#inFlight.set(channelId, (this.#inFlight.get(channelId) ?? 0) + 1);
		this.mark(channelId);
	}

	end(channelId: string): void {
		this.mark(channelId);
		let left = (this.#inFlight.get(channelId) ?? 1) - 1;
		if (left > 0) this.#inFlight.set(channelId, left);
		else this.#inFlight.delete(channelId);
	}

	/** Drops a deleted channel's entry while raising the fail-closed floor past its last epoch. */
	forget(channelId: string): void {
		let current = this.#epochs.get(channelId);
		this.#epochs.delete(channelId);
		this.#evictedFloor = Math.max(this.#evictedFloor, current ?? this.#evictedFloor) + 1;
	}

	get size(): number {
		return this.#epochs.size;
	}
}

export type OpenChannelCheck = {
	epochs: ChannelMutationEpochs;
	repositoryId: string;
	deleting: (channelId: string) => boolean;
	archiving: (channelId: string) => boolean;
	recentlyDeleted: (channelId: string) => boolean;
	now?: () => number;
};

/**
 * Returns the admitted channel snapshot if it is still current for this socket's open
 * flow; otherwise returns `undefined` so the caller reads fresh from storage.
 */
export function freshOpenChannel(
	carried: SocketOpenChannel | undefined,
	channelId: string,
	check: OpenChannelCheck,
): ChannelRecord | undefined {
	if (!carried) return undefined;
	if (carried.channel.id !== channelId || carried.channel.repositoryId !== check.repositoryId) {
		return undefined;
	}
	if (
		check.deleting(channelId)
		|| check.archiving(channelId)
		|| check.recentlyDeleted(channelId)
		|| check.epochs.busy(channelId)
	) {
		return undefined;
	}
	if (check.epochs.epoch(channelId) !== carried.epoch) return undefined;
	let parentId = carried.channel.parentChannelId;
	if (parentId !== undefined) {
		if (
			check.deleting(parentId)
			|| check.recentlyDeleted(parentId)
			|| check.epochs.busy(parentId)
		) {
			return undefined;
		}
		if (
			carried.parentEpoch !== undefined
			&& check.epochs.epoch(parentId) !== carried.parentEpoch
		) {
			return undefined;
		}
	}
	let now = check.now?.() ?? performance.now();
	if (now - carried.at > OPEN_CHANNEL_MAX_AGE_MS || now < carried.at) return undefined;
	return carried.channel;
}

/**
 * Consumes `data.openChannel` once for the socket's first `plan:open`, always clearing the slot so
 * subsequent opens on the same socket read fresh from storage.
 */
export function takeOpenChannel(
	data: { room: string; repositoryId: string; openChannel?: SocketOpenChannel },
	check: Omit<OpenChannelCheck, "repositoryId">,
): ChannelRecord | undefined {
	let carried = data.openChannel;
	data.openChannel = undefined;
	return freshOpenChannel(carried, data.room, { ...check, repositoryId: data.repositoryId });
}

/**
 * Runs an async read that accepts an optional `ChannelRecord` (`run(known)`), passing the
 * carried snapshot only if it is fresh beforehand and re-running with a fresh read (`run(undefined)`)
 * if any channel mutation landed while `run` awaited async work (such as `readPoolRunners`).
 */
export async function withFreshOpenChannel<T>(
	snapshot: SocketOpenChannel | undefined,
	channelId: string,
	check: OpenChannelCheck,
	run: (known: ChannelRecord | undefined) => Promise<T>,
): Promise<T> {
	let known = freshOpenChannel(snapshot, channelId, check);
	let result = await run(known);
	if (known !== undefined && freshOpenChannel(snapshot, channelId, check) === undefined) {
		return run(undefined);
	}
	return result;
}

/**
 * Wraps every mutator on `storage.channels` plus `storage.collaboration.commit` and
 * `storage.collaboration.replace` (covering every `UPDATE`/`DELETE` on `channels`) so every
 * in-process channel write marks `epochs` in flight before touching storage and bumps it on exit.
 */
export function trackChannelMutations(
	storage: Pick<StorageAdapter, "channels" | "collaboration">,
	epochs: ChannelMutationEpochs,
): void {
	let channels = storage.channels;
	let origDelete = channels.delete.bind(channels);
	let wrap = <A extends unknown[], R>(
		fn: (...args: A) => Promise<R>,
		idOf: (...args: A) => string,
	) =>
	async (...args: A): Promise<R> => {
		let id = idOf(...args);
		epochs.begin(id);
		try {
			return await fn(...args);
		} finally {
			epochs.end(id);
		}
	};
	channels.rename = wrap(channels.rename.bind(channels), input => input.id);
	channels.setFullWidth = wrap(channels.setFullWidth.bind(channels), input => input.id);
	channels.setNeeds = wrap(channels.setNeeds.bind(channels), input => input.id);
	channels.fixOs = wrap(channels.fixOs.bind(channels), input => input.id);
	channels.markPlannerReset = wrap(channels.markPlannerReset.bind(channels), id => id);
	channels.archive = wrap(channels.archive.bind(channels), input => input.id);
	channels.restore = wrap(channels.restore.bind(channels), input => input.id);
	channels.delete = async input => {
		epochs.begin(input.id);
		let deleted: ChannelRecord[] | undefined;
		try {
			deleted = await origDelete(input);
			return deleted;
		} finally {
			epochs.end(input.id);
			if (deleted) { for (let row of deleted) epochs.forget(row.id); }
		}
	};
	channels.publishDescription = wrap(
		channels.publishDescription.bind(channels),
		input => input.channelId,
	);
	storage.collaboration.commit = wrap(
		storage.collaboration.commit.bind(storage.collaboration),
		input => input.channelId,
	);
	storage.collaboration.replace = wrap(
		storage.collaboration.replace.bind(storage.collaboration),
		input => input.channelId,
	);
}
