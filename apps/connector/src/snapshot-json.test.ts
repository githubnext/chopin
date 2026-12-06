import { expect, test } from "bun:test";
import { readSnapshotJson } from "./snapshot-json";

/** A report stream that sends `chunks`, then waits, and says when its reader stops it. */
function report(chunks: string[]) {
	let stopped = 0;
	let body = new ReadableStream<Uint8Array>({
		start(controller) {
			for (let chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
		},
		pull: () => new Promise<void>(() => {}),
		cancel() {
			stopped++;
		},
	});
	return { body, stopped: () => stopped };
}

test("a report read its owner stops returns nothing and stops reading the stream", async () => {
	let stream = report(['{"saved":']);
	let owner = new AbortController();
	let read = readSnapshotJson(stream.body, 1024, owner.signal);
	owner.abort();
	expect(await read).toBeUndefined();
	expect(stream.stopped()).toBe(1);
});

test("a report longer than its limit returns nothing and stops reading the stream", async () => {
	let stream = report(["x".repeat(600), "x".repeat(600)]);
	expect(await readSnapshotJson(stream.body, 1024, new AbortController().signal)).toBeUndefined();
	expect(stream.stopped()).toBe(1);
});
