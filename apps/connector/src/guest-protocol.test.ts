import { expect, test } from "bun:test";
import {
	BadRequest,
	GuestProtocolError,
	MAX_FILE,
	parseFromGuest,
	parseRequest,
} from "./guest-protocol";

/** A `put` of `bytes` bytes as the host sends it. */
function put(bytes: number) {
	let data = Buffer.alloc(bytes, 7).toString("base64");
	return Buffer.from(
		JSON.stringify({ id: 1, op: "put", launch: "launch-1", name: "planner", data }),
	);
}

test("a put carries at most MAX_FILE bytes, counted as they decode, whatever the base64's padding", () => {
	expect(parseRequest(put(MAX_FILE))).toMatchObject({ op: "put", name: "planner" });
	for (let over of [MAX_FILE + 1, MAX_FILE + 2, MAX_FILE + 3]) {
		expect(() => parseRequest(put(over)), String(over)).toThrow(BadRequest);
	}
});

/** A launcher's answer to `hello` with `boot` as its boot id. */
function hello(boot: unknown) {
	return Buffer.from(JSON.stringify({ id: 1, ok: true, version: 1, boot, reseeds: false }));
}

test("a hello without a boot id is refused, so the host never takes a missing one for a boot it knows", () => {
	expect(parseFromGuest(hello("4f1c"))).toMatchObject({ ok: true, boot: "4f1c" });
	for (let boot of ["", undefined, 7, "b".repeat(65)]) {
		expect(() => parseFromGuest(hello(boot)), String(boot)).toThrow(GuestProtocolError);
	}
});
