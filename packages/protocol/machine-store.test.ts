import { describe, expect, test } from "bun:test";

import { machineStoreAnswer, POOL_STORE_BRIDGE, repositoryStoreAnswer } from "./machine-store";
import {
	POOL_STORE_ANSWER,
	READ_BY_0_0_67,
	REPOSITORY_STORE_ANSWER,
} from "./machine-store.test-fixtures";

describe("how a connector reads Chopin's answer naming its database server", () => {
	test("takes the server alone, from this release's connector and 0.0.67's", () => {
		expect(machineStoreAnswer(POOL_STORE_ANSWER)).toEqual({ url: POOL_STORE_ANSWER.url });
		expect(READ_BY_0_0_67.machineStore(POOL_STORE_ANSWER)).toBe(true);
		// An earlier Chopin's answer, which named neither a user nor a database: 0.0.67 took no such
		// answer, so its machines kept no sessions anywhere but on the machine.
		let bare = {
			url: "postgresql://db.example.com:5432/?sslmode=verify-full",
			repositoriesOnly: true,
		};
		expect(machineStoreAnswer(bare)).toEqual({ url: bare.url });
		expect(READ_BY_0_0_67.machineStore(bare)).toBe(false);
	});

	test("names no login it could be: the bridge is neither a machine's nor a repository's", () => {
		let url = new URL(POOL_STORE_ANSWER.url);
		expect([url.username, url.pathname]).toEqual([POOL_STORE_BRIDGE, `/${POOL_STORE_BRIDGE}`]);
		expect(POOL_STORE_BRIDGE).not.toMatch(/^[mr]_/);
	});

	test("takes no password, and nothing but a PostgreSQL server", () => {
		for (
			let url of [
				"postgresql://pool-store-bridge:secret@db.example.com:5432/pool-store-bridge",
				"postgresql://db.example.com:5432/?password=secret",
				"mysql://db.example.com:3306/",
				"not a url",
			]
		) {
			expect(machineStoreAnswer({ url, repositoriesOnly: true }), url).toBeUndefined();
		}
		for (let answer of [undefined, null, "postgresql://db.example.com/", {}]) {
			expect(machineStoreAnswer(answer)).toBeUndefined();
		}
	});
});

describe("how a connector reads a launch's login to its repository's database", () => {
	test("takes Chopin's answer whole, from this release's connector and 0.0.67's", () => {
		expect(repositoryStoreAnswer(REPOSITORY_STORE_ANSWER)).toEqual(REPOSITORY_STORE_ANSWER);
		expect(READ_BY_0_0_67.repositoryStore(REPOSITORY_STORE_ANSWER)).toBe(true);
		let { validMs: _, ...earlier } = REPOSITORY_STORE_ANSWER;
		expect(repositoryStoreAnswer(earlier)).toEqual(earlier);
	});

	test("refuses a password in its URL, a login its URL doesn't name, and no deadline", () => {
		let url = new URL(REPOSITORY_STORE_ANSWER.url);
		url.password = "leaked";
		let { expiresAt: _, ...endless } = REPOSITORY_STORE_ANSWER;
		for (
			let answer of [
				{ ...REPOSITORY_STORE_ANSWER, url: url.href },
				{ ...REPOSITORY_STORE_ANSWER, login: `${REPOSITORY_STORE_ANSWER.login.slice(0, -1)}0` },
				{ ...REPOSITORY_STORE_ANSWER, password: "" },
				endless,
				{ ...REPOSITORY_STORE_ANSWER, url: POOL_STORE_ANSWER.url },
			]
		) {
			expect(repositoryStoreAnswer(answer)).toBeUndefined();
			expect(READ_BY_0_0_67.repositoryStore(answer)).toBe(false);
		}
	});
});
