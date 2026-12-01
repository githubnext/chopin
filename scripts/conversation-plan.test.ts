import { expect, test } from "bun:test";

import { options } from "./conversation-plan";
import { inputs, shardOf } from "./conversation-plan-worker";

const IMAGES = ["--image", "chopin-conversation-plan:ci", "--postgres-image", "postgres:17"];

test("the suite runs whole without a shard, and in one share of it with one", () => {
	expect(options(IMAGES)).toEqual({
		image: "chopin-conversation-plan:ci",
		postgresImage: "postgres:17",
	});
	expect(options([...IMAGES, "--shard", "2/6"])).toEqual({
		image: "chopin-conversation-plan:ci",
		postgresImage: "postgres:17",
		shard: "2/6",
	});
});

test("a shard is a share from 1/1 to 64/64, and nothing else reaches the sealed worker", () => {
	for (let value of ["1/1", "6/6", "64/64", "3/10"]) expect(shardOf(value)).toBe(value);
	for (
		let value of ["0/6", "7/6", "1/65", "01/6", "1/06", "1/6 ", "-1/6", "1/6;id", "", undefined]
	) {
		expect(shardOf(value)).toBeUndefined();
	}
	for (let value of ["7/6", "1/6/2", "x"]) {
		expect(() => options([...IMAGES, "--shard", value])).toThrow();
	}
	expect(() => options([...IMAGES, "--shard", "1/6", "--shard", "2/6"])).toThrow();
	expect(() => options(["--shard", "1/6", "--image", "chopin-conversation-plan:ci"])).toThrow();
});

test("the worker takes the shard it was handed only when it is well formed", () => {
	let nonce = "a".repeat(32);
	let owned = {
		CHOPIN_RUN_NONCE: nonce,
		SESSION_SIGNING_KEY: "b".repeat(64),
		CHOPIN_SOURCE_COMMIT: "c".repeat(40),
		DATABASE_URL: `postgres://cp_${nonce}:${
			"d".repeat(64)
		}@127.0.0.1:30000/cp_${nonce}?sslmode=disable`,
	};
	expect(inputs(owned).shard).toBeUndefined();
	expect(inputs({ ...owned, CHOPIN_CONVERSATION_PLAN_SHARD: "4/6" }).shard).toBe("4/6");
	for (let value of ["9/6", "4/6 --grep x", ""]) {
		expect(() => inputs({ ...owned, CHOPIN_CONVERSATION_PLAN_SHARD: value })).toThrow();
	}
});
