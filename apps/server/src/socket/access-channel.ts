import { freshOpenChannel } from "./open-channel";

import type { ChannelRecord } from "../storage/model";
import type { OpenChannelCheck, SocketOpenChannel } from "./open-channel";

/**
 * The channel a socket's access check decides on (`checkAccess` in main.ts): the socket's own last
 * read of it, while nothing has changed or is changing the channel since and it is recent
 * (`freshOpenChannel`, as a socket's open reuses its admission's read); otherwise read now. A read
 * is kept for the socket's next check only where no channel write was under way or landed across
 * it, and never for a child document, whose parent's changes it doesn't carry. A forced check
 * always reads now. Never shared across sockets.
 */
export async function accessChannel(
	data: { room: string; accessChannel?: SocketOpenChannel },
	check: OpenChannelCheck,
	read: (id: string) => Promise<ChannelRecord | undefined>,
	force: boolean,
): Promise<ChannelRecord | undefined> {
	let id = data.room;
	if (!force) {
		let kept = freshOpenChannel(data.accessChannel, id, check);
		if (kept) return kept;
	}
	data.accessChannel = undefined;
	let busy = check.epochs.busy(id);
	let epoch = check.epochs.epoch(id);
	let at = check.now?.() ?? performance.now();
	let channel = await read(id);
	if (
		channel && channel.parentChannelId === undefined && !busy && !check.epochs.busy(id)
		&& check.epochs.epoch(id) === epoch
	) {
		data.accessChannel = { channel, epoch, at };
	}
	return channel;
}
