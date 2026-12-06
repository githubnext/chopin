import { describe, expect, it } from "bun:test";

import { StorageUnreachable, unavailable } from "./errors";
import { PostgresStorage } from "./postgres/adapter";
import { databaseHost, untilReachable } from "./reachable";

function quiet() {
	let lines: string[] = [];
	return {
		lines,
		log: { info: (line: string) => lines.push(line), warn: (line: string) => lines.push(line) },
	};
}

function dropped(): StorageUnreachable {
	return new StorageUnreachable(
		"cannot check storage",
		"failed to connect",
		new Error("Failed to connect"),
	);
}

describe("waiting for the database", () => {
	it("tries again until the database answers, and says so once at the start and once at the end", async () => {
		let { lines, log } = quiet();
		let tries = 0;
		let answered = await untilReachable(async () => {
			if (++tries < 4) throw dropped();
			return "ready";
		}, { where: "db:5432", firstMs: 1, longestMs: 2, log });

		expect(answered).toBe("ready");
		expect(tries).toBe(4);
		expect(lines).toEqual([
			"chopin: can't reach the database at db:5432 (failed to connect); trying again until it answers",
			"chopin: the database at db:5432 answered after 0 s (4 tries)",
		]);
	});

	it("says it is still waiting at each reminder", async () => {
		let { lines, log } = quiet();
		let tries = 0;
		await untilReachable(async () => {
			if (++tries < 3) throw dropped();
		}, { where: "db:5432", firstMs: 20, reminderMs: 10, log });

		expect(lines[1]).toStartWith(
			"chopin: still waiting for the database at db:5432 after 0 s (2 tries; failed to connect)",
		);
		expect(lines).toHaveLength(3);
	});

	it("throws any other failure at once, such as a database that isn't set up", async () => {
		let tries = 0;
		let failure = unavailable(
			"cannot check storage",
			new Error('relation "storage_leases" does not exist'),
		);
		let waited = untilReachable(async () => {
			tries++;
			throw failure;
		}, { where: "db:5432", firstMs: 1, log: quiet().log });

		await expect(waited).rejects.toBe(failure);
		expect(tries).toBe(1);
	});

	it("names the database by host and port, never with its password", () => {
		expect(databaseHost("postgresql://chopin:hunter2@pg.internal:5432/chopin?sslmode=require"))
			.toBe(
				"pg.internal:5432",
			);
		expect(databaseHost("postgresql://chopin:hunter2@pg.internal/chopin")).toBe("pg.internal");
		expect(databaseHost("not a url hunter2")).toBe("the configured URL");
	});

	it(
		"takes a database that accepts the connection but never answers as one it can't reach, within seconds",
		async () => {
			let silent = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
			let storage = new PostgresStorage(
				`postgresql://chopin:chopin@127.0.0.1:${silent.port}/chopin?sslmode=disable`,
			);
			try {
				let started = performance.now();
				let failure = await storage.health().then(() => undefined, (err: unknown) => err);
				expect(failure).toBeInstanceOf(StorageUnreachable);
				expect(performance.now() - started).toBeLessThan(6_000);
			} finally {
				await storage.close().catch(() => {});
				silent.stop(true);
			}
		},
		10_000,
	);

	it("takes a port nothing listens on as a database it can't reach", async () => {
		let storage = new PostgresStorage(
			"postgresql://chopin:chopin@127.0.0.1:1/chopin?sslmode=disable",
		);
		try {
			let failure = await storage.health().then(() => undefined, (err: unknown) => err);
			expect(failure).toBeInstanceOf(StorageUnreachable);
			expect((failure as StorageUnreachable).reason).toBe("failed to connect");
		} finally {
			await storage.close().catch(() => {});
		}
	});
});
