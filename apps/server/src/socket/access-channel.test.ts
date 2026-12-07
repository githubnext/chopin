import { describe, expect, it } from "bun:test";

import { MemoryStorage } from "../storage/memory/adapter";
import { userAndChannel } from "../storage/contract-support";
import { accessChannel } from "./access-channel";
import {
	ChannelMutationEpochs,
	OPEN_CHANNEL_MAX_AGE_MS,
	trackChannelMutations,
} from "./open-channel";

import type { SocketOpenChannel } from "./open-channel";

/** A socket's access checks against a real store whose channel writes move the epochs. */
async function socket() {
	let storage = new MemoryStorage();
	let epochs = new ChannelMutationEpochs();
	trackChannelMutations(storage, epochs);
	let { channelId, repositoryId } = await userAndChannel(storage);
	let reads = 0;
	let read = async (id: string) => {
		reads++;
		return storage.channels.get(id);
	};
	let clock = 1_000;
	let flags = { deleting: false, archiving: false, recentlyDeleted: false };
	let check = {
		epochs,
		repositoryId,
		deleting: () => flags.deleting,
		archiving: () => flags.archiving,
		recentlyDeleted: () => flags.recentlyDeleted,
		now: () => clock,
	};
	let data: { room: string; accessChannel?: SocketOpenChannel } = { room: channelId };
	return {
		storage,
		epochs,
		flags,
		data,
		reads: () => reads,
		advance: (ms: number) => clock += ms,
		check: (force = false) => accessChannel(data, check, read, force),
	};
}

describe("a socket's access check, and the channel it decides on", () => {
	it("decides each frame after the first on the socket's last read while nothing changed the channel", async () => {
		let s = await socket();
		let first = await s.check();
		let second = await s.check();
		let third = await s.check();
		expect(second).toEqual(first);
		expect(third).toEqual(first);
		expect(s.reads()).toBe(1);
	});

	it("reads again once the channel changed, a write is under way, or the read is too old", async () => {
		let s = await socket();
		await s.check();
		await s.storage.channels.rename({
			id: s.data.room,
			title: "Renamed",
			now: new Date(),
		});
		expect((await s.check())?.title).toBe("Renamed");
		expect(s.reads()).toBe(2);

		s.epochs.begin(s.data.room);
		await s.check();
		await s.check();
		expect(s.reads()).toBe(4);
		s.epochs.end(s.data.room);

		await s.check();
		s.advance(OPEN_CHANNEL_MAX_AGE_MS + 1);
		await s.check();
		expect(s.reads()).toBe(6);
	});

	it("keeps nothing from a read a write overlapped, so the next check reads again", async () => {
		let s = await socket();
		// The read is under way as a write begins and ends.
		let data = s.data;
		let epochs = s.epochs;
		let storage = s.storage;
		let room = data.room;
		let overlapped = accessChannel(data, {
			epochs,
			repositoryId: (await storage.channels.get(room))!.repositoryId,
			deleting: () => false,
			archiving: () => false,
			recentlyDeleted: () => false,
		}, async id => {
			epochs.begin(id);
			epochs.end(id);
			return storage.channels.get(id);
		}, false);
		await overlapped;
		expect(data.accessChannel).toBeUndefined();
	});

	it("reads again for a forced check, and while the document is being deleted or archived", async () => {
		let s = await socket();
		await s.check();
		await s.check(true);
		expect(s.reads()).toBe(2);
		s.flags.archiving = true;
		await s.check();
		expect(s.reads()).toBe(3);
		s.flags.archiving = false;
		s.flags.deleting = true;
		await s.check();
		expect(s.reads()).toBe(4);
	});

	it("keeps no read of a child document, whose parent's changes it can't see", async () => {
		let s = await socket();
		let parent = (await s.storage.channels.get(s.data.room))!;
		let child = await s.storage.channels.create({
			id: crypto.randomUUID(),
			repositoryId: parent.repositoryId,
			repositoryOwner: parent.repositoryOwner,
			repositoryName: parent.repositoryName,
			title: "Child",
			createdBy: parent.createdBy,
			parentChannelId: parent.id,
			now: new Date(),
		});
		s.data.room = child.id;
		await s.check();
		await s.check();
		expect(s.reads()).toBe(2);
	});
});
