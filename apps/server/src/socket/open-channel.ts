import type { ChannelRecord } from "../storage/model";
import type { StorageAdapter } from "../storage/port";

/** Maximum age of an admitted channel snapshot reused during one socket's open + first `plan:open`. */
export const OPEN_CHANNEL_MAX_AGE_MS = 5_000;

/**
 * Per-socket one-shot snapshot of the channel row read during `/ws` admission (`admit`),
 * valid only while no channel mutation (`ChannelMutationEpochs`) has occurred and within
 * `OPEN_CHANNEL_MAX_AGE_MS`. Never shared across sockets.
 */
export type SocketOpenChannel = {
	channel: ChannelRecord;
	epoch: number;
	at: number;
};

/**
 * Monotonic per-channel mutation counter tracking channel metadata/lifecycle writes on this single
 * writer process so an opening socket can safely skip duplicate `channels.get` reads while
 * invalidating immediately on any archive, restore, delete, rename, full-width, description, or
 * runner-needs update.
 */
export class ChannelMutationEpochs {
	#epochs = new Map<string, number>();

	epoch(channelId: string): number {
		return this.#epochs.get(channelId) ?? 0;
	}

	mark(channelId: string): void {
		this.#epochs.set(channelId, (this.#epochs.get(channelId) ?? 0) + 1);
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
	) {
		return undefined;
	}
	if (check.epochs.epoch(channelId) !== carried.epoch) return undefined;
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
 * Wraps every mutator on `storage.channels` (plus title-changing `storage.collaboration.commit`)
 * so every in-process write to `channels` bumps `epochs` before and after the write.
 */
export function trackChannelMutations(
	storage: Pick<StorageAdapter, "channels" | "collaboration">,
	epochs: ChannelMutationEpochs,
): void {
	let channels = storage.channels;
	let wrap = <A extends unknown[], R>(
		fn: (...args: A) => Promise<R>,
		idOf: (...args: A) => string,
		extraAfter?: (result: R) => readonly string[],
	) =>
	async (...args: A): Promise<R> => {
		let id = idOf(...args);
		epochs.mark(id);
		try {
			let result = await fn(...args);
			epochs.mark(id);
			if (extraAfter) { for (let extra of extraAfter(result)) epochs.mark(extra); }
			return result;
		} catch (error) {
			epochs.mark(id);
			throw error;
		}
	};
	channels.rename = wrap(channels.rename.bind(channels), input => input.id);
	channels.setFullWidth = wrap(channels.setFullWidth.bind(channels), input => input.id);
	channels.setNeeds = wrap(channels.setNeeds.bind(channels), input => input.id);
	channels.fixOs = wrap(channels.fixOs.bind(channels), input => input.id);
	channels.markPlannerReset = wrap(channels.markPlannerReset.bind(channels), id => id);
	channels.archive = wrap(channels.archive.bind(channels), input => input.id);
	channels.restore = wrap(channels.restore.bind(channels), input => input.id);
	channels.delete = wrap(
		channels.delete.bind(channels),
		input => input.id,
		deleted => deleted.map(row => row.id),
	);
	channels.publishDescription = wrap(
		channels.publishDescription.bind(channels),
		input => input.channelId,
	);
	let commit = storage.collaboration.commit.bind(storage.collaboration);
	storage.collaboration.commit = async input => {
		if (input.title === undefined) return commit(input);
		epochs.mark(input.channelId);
		try {
			return await commit(input);
		} finally {
			epochs.mark(input.channelId);
		}
	};
}
