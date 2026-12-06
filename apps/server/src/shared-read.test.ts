import { describe, expect, it } from "bun:test";

import { sharedRead } from "./shared-read";

describe("a read shared while it runs", () => {
	it("is made once for every caller that asks for its key while it runs", async () => {
		let reads = new Map<string, Promise<number>>();
		let made = 0;
		let finish!: (value: number) => void;
		let read = () => {
			made++;
			return new Promise<number>(resolve => (finish = resolve));
		};
		let first = sharedRead(reads, "room-1", read);
		let second = sharedRead(reads, "room-1", read);
		finish(7);
		expect(await Promise.all([first, second])).toEqual([7, 7]);
		expect(made).toBe(1);
	});

	it("is made again for a caller that asks once it has finished, and for another key", async () => {
		let reads = new Map<string, Promise<string>>();
		let made: string[] = [];
		let read = (key: string) => () => {
			made.push(key);
			return Promise.resolve(key);
		};
		await sharedRead(reads, "room-1", read("room-1"));
		await sharedRead(reads, "room-1", read("room-1"));
		await sharedRead(reads, "room-2", read("room-2"));
		expect(made).toEqual(["room-1", "room-1", "room-2"]);
		expect(reads.size).toBe(0);
	});

	it("fails every caller that shared a read that failed, and the next caller reads again", async () => {
		let reads = new Map<string, Promise<number>>();
		let fail!: (error: Error) => void;
		let first = sharedRead(
			reads,
			"room-1",
			() => new Promise<number>((_, reject) => (fail = reject)),
		);
		let second = sharedRead(reads, "room-1", () => Promise.resolve(1));
		fail(new Error("database unavailable"));
		await expect(first).rejects.toThrow("database unavailable");
		await expect(second).rejects.toThrow("database unavailable");
		expect(await sharedRead(reads, "room-1", () => Promise.resolve(2))).toBe(2);
	});
});
