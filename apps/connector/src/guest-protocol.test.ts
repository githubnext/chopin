import { expect, test } from "bun:test";
import { BadRequest, MAX_FILE, parseRequest } from "./guest-protocol";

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
