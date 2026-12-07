import { describe, expect, it } from "bun:test";

import { HELD_AT_MOST, KeyVaultHold } from "./key-vault-hold";

/** A hold whose clock and waits the test drives: each wait is recorded and passes at once. */
function driven() {
	let now = 0;
	let waits: number[] = [];
	let lines: string[] = [];
	let hold = new KeyVaultHold({
		now: () => now,
		wait: async ms => {
			waits.push(ms);
			now += ms;
		},
		log: line => lines.push(line),
	});
	return { hold, waits, lines, advance: (ms: number) => (now += ms) };
}

const VALUE = {
	table: "web_sessions" as const,
	row: "4f2a9c1e-login",
	form: "kv:https://v/keys/k/1",
};

describe("values held while Key Vault doesn't answer", () => {
	it("are tried again 1 s after, doubling to 60 s, until stored, with one log line each that names no secret", async () => {
		let { hold, waits, lines } = driven();
		let tries = 0;
		let outcome = await hold.hold(VALUE, async () => ++tries < 9 ? "retry" : "stored");
		expect(outcome).toBe("stored");
		expect(waits).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000, 60_000]);
		expect(lines).toEqual([
			"chopin: holding a renewal of web_sessions 4f2a9c1e… sealed under kv:https://v/keys/k/1 until Key Vault answers (1 held, oldest 0 s)",
		]);
		expect(hold.status()).toEqual({ count: 0, oldestSeconds: 0 });
	});

	it("are counted while held, with the oldest one's age, and let go of once their row is gone", async () => {
		let { hold, advance } = driven();
		let release = Promise.withResolvers<void>();
		let first = hold.hold(VALUE, async () => {
			await release.promise;
			return "gone";
		});
		advance(5_000);
		let second = hold.hold({ ...VALUE, row: "second" }, async () => "stored");
		expect(await second).toBe("stored");
		// The first has been held through its own first wait (1 s), 5 s, and the second's wait (1 s).
		expect(hold.status()).toEqual({ count: 1, oldestSeconds: 7 });
		release.resolve();
		expect(await first).toBe("gone");
		expect(hold.status()).toEqual({ count: 0, oldestSeconds: 0 });
	});

	it(`admit no renewal once ${HELD_AT_MOST} are held, or once the oldest has waited longer than the renewal's token would live`, async () => {
		let { hold, advance } = driven();
		expect(hold.admits(8 * 60 * 60_000)).toBe(true);
		let release = Promise.withResolvers<void>();
		let held = [hold.hold(VALUE, async () => {
			await release.promise;
			return "stored";
		})];
		advance(10 * 60_000);
		expect(hold.admits(8 * 60 * 60_000)).toBe(true);
		// Key Vault hasn't answered for longer than the token it would store lives.
		expect(hold.admits(5 * 60_000)).toBe(false);
		for (let index = 1; index < HELD_AT_MOST; index++) {
			held.push(hold.hold({ ...VALUE, row: `row-${index}` }, async () => {
				await release.promise;
				return "stored";
			}));
		}
		expect(hold.status().count).toBe(HELD_AT_MOST);
		expect(hold.admits(8 * 60 * 60_000)).toBe(false);
		release.resolve();
		await Promise.all(held);
		expect(hold.admits(5 * 60_000)).toBe(true);
	});
});
