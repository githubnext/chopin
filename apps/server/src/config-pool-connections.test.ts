import { expect, test } from "bun:test";
import { configured } from "./config-conversation.test-fixtures";

test("POOL_CONNECTIONS_MAX defaults to 4096 live pool connections", () => {
	expect(configured().poolConnectionsMax).toBe(4096);
});

test("POOL_CONNECTIONS_MAX takes a whole number from 32 to 100000", () => {
	for (let [value, most] of [["32", 32], ["1024", 1024], ["100000", 100_000]] as const) {
		expect(configured({ POOL_CONNECTIONS_MAX: value }).poolConnectionsMax).toBe(most);
	}
});

test("POOL_CONNECTIONS_MAX refuses anything else", () => {
	for (let value of ["", "0", "31", "100001", "-1", "1.5", "4k", "1e4", " 4096"]) {
		expect(() => configured({ POOL_CONNECTIONS_MAX: value }), value).toThrow(
			"POOL_CONNECTIONS_MAX must be a whole number from 32 to 100000",
		);
	}
});
