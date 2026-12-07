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
		let place = hold.admit(8 * 60 * 60_000);
		expect(place).toBeDefined();
		place!.release();
		let release = Promise.withResolvers<void>();
		let held = [hold.hold(VALUE, async () => {
			await release.promise;
			return "stored";
		})];
		advance(10 * 60_000);
		hold.admit(8 * 60 * 60_000)!.release();
		// Key Vault hasn't answered for longer than the token it would store lives.
		expect(hold.admit(5 * 60_000)).toBeUndefined();
		for (let index = 1; index < HELD_AT_MOST; index++) {
			held.push(hold.hold({ ...VALUE, row: `row-${index}` }, async () => {
				await release.promise;
				return "stored";
			}));
		}
		expect(hold.status().count).toBe(HELD_AT_MOST);
		expect(hold.admit(8 * 60 * 60_000)).toBeUndefined();
		release.resolve();
		await Promise.all(held);
		expect(hold.admit(5 * 60_000)).toBeDefined();
	});

	it(`count each renewal under way against the ${HELD_AT_MOST} as it may yet have to be held, so held ones never pass it`, async () => {
		let { hold } = driven();
		let places = Array.from({ length: HELD_AT_MOST }, () => hold.admit(60_000));
		expect(places.every(place => place !== undefined)).toBe(true);
		expect(hold.admit(60_000)).toBeUndefined();
		// One of them is held: it keeps its place, and nothing more is admitted.
		let release = Promise.withResolvers<void>();
		let held = hold.hold(VALUE, async () => {
			await release.promise;
			return "stored";
		}, places[0]);
		expect(hold.status().count).toBe(1);
		expect(hold.admit(60_000)).toBeUndefined();
		// Another stored, or let go of, without being held: its place frees one.
		places[1]!.release();
		places[1]!.release();
		let next = hold.admit(60_000);
		expect(next).toBeDefined();
		expect(hold.admit(60_000)).toBeUndefined();
		release.resolve();
		await held;
		expect(hold.admit(60_000)).toBeDefined();
	});
});

describe("values held as their process hands over", () => {
	/** A hold whose waits never pass: only a hand-over ends one. */
	function stalled() {
		let lines: string[] = [];
		let hold = new KeyVaultHold({
			wait: () => new Promise<void>(() => {}),
			log: line => lines.push(line),
		});
		return { hold, lines };
	}

	it("are each tried once more at once: one stored then is kept, and one that still can't be is let go of", async () => {
		let { hold, lines } = stalled();
		let answers = { first: "retry", second: "retry" } as Record<string, "retry" | "stored">;
		let tries = { first: 0, second: 0 } as Record<string, number>;
		let letGo: string[] = [];
		let held = ["first", "second"].map(row =>
			hold.hold(
				{ ...VALUE, row },
				async () => {
					tries[row]!++;
					return answers[row]!;
				},
				undefined,
				async () => {
					letGo.push(row);
				},
			)
		);
		expect(hold.status().count).toBe(2);
		// Key Vault answers for the first just as its process hands over.
		answers.first = "stored";
		expect(await hold.handOver(1_000)).toBe(0);
		expect(await Promise.all(held)).toEqual(["stored", "let go"]);
		expect(tries).toEqual({ first: 1, second: 1 });
		expect(letGo).toEqual(["second"]);
		expect(hold.status()).toEqual({ count: 0, oldestSeconds: 0 });
		expect(lines.at(-1)).toBe(
			"chopin: handing over, let go of a renewal of web_sessions second… sealed under kv:https://v/keys/k/1 that Key Vault didn't answer for",
		);
	});

	it("are let go of after one try once the hand-over has begun", async () => {
		let { hold } = stalled();
		expect(await hold.handOver(1_000)).toBe(0);
		let tries = 0;
		let letGo = 0;
		let outcome = await hold.hold(
			VALUE,
			async () => {
				tries++;
				return "retry";
			},
			undefined,
			async () => {
				letGo++;
			},
		);
		expect([outcome, tries, letGo]).toEqual(["let go", 1, 1]);
	});

	it("are counted as still held where letting go of them outlasts the hand-over's time", async () => {
		let { hold } = stalled();
		let letting = Promise.withResolvers<void>();
		let held = hold.hold(VALUE, async () => "retry", undefined, () => letting.promise);
		expect(await hold.handOver(20)).toBe(1);
		letting.resolve();
		expect(await held).toBe("let go");
		expect(hold.status().count).toBe(0);
	});
});
