/**
 * The values a process holds in its memory alone while Key Vault doesn't answer: each one a renewal
 * whose store an operator's retirement refused (its form was fenced), which can't be sealed again
 * under the form new values are sealed under until Key Vault answers. It is stored then, and its
 * custody record with it. Until then it is lost if its process stops, and its custody record keeps
 * the retirement from being certified. So a process holds at most `HELD_AT_MOST`, and asks no
 * provider for a renewal it might have to hold once it holds that many, or once Key Vault has gone
 * unanswered for longer than the renewal's token would live: the sign-in keeps the token it has. A
 * process that hands over tries each once more, and lets go of one it still can't store
 * (`handOver`): a sign-in's renewal is then revoked at GitHub, so nothing it got stays live.
 */

/**
 * At most this many values held per process. Each is a live credential in one process's memory,
 * so the bound keeps what one crash during a Key Vault outage can lose to a list an operator can
 * read through. While Key Vault answers, a retirement holds none: a refused value is sealed again
 * under the newest form at once.
 */
export const HELD_AT_MOST = 32;
/** How long the first wait before trying again is; each doubles, up to `LONGEST_WAIT_MS`. */
const FIRST_WAIT_MS = 1_000;
const LONGEST_WAIT_MS = 60_000;

/** What a held value is, for the log and the health answer: where it goes, and its form. */
export type HeldValue = {
	table: "web_sessions" | "ai_credentials";
	/** The row it goes to: a login's id, of which only the start is logged, or an AI account. */
	row: string;
	/** The form it was sealed under when the fence refused it. */
	form: string;
};

/** What trying to store a held value came to: `retry` while Key Vault or storage doesn't answer. */
export type HeldOutcome = "stored" | "gone" | "retry";

/**
 * A renewal's place under the bound, taken before its provider is asked (`KeyVaultHold.admit`):
 * kept while it may yet have to be held, and handed to `hold` where it is. Released, as often as
 * its holder likes, once what it got is stored or let go of.
 */
export type HoldPlace = { release(): void };

export class KeyVaultHold {
	/** Each value held, since when, and what ends its waiting as its process hands over. */
	readonly #held = new Set<{ since: number; handOver: () => void; done: Promise<void> }>();
	/** The renewals under way that may yet have to be held, each with its place. */
	readonly #places = new Set<object>();
	/** Whether its process hands over: a value held from then on is tried once, then let go of. */
	#handingOver = false;
	readonly #now: () => number;
	readonly #wait: (ms: number) => Promise<void>;
	readonly #log: (line: string) => void;

	constructor(
		options: {
			now?: () => number;
			wait?: (ms: number) => Promise<void>;
			log?: (line: string) => void;
		} = {},
	) {
		this.#now = options.now ?? (() => performance.now());
		this.#wait = options.wait ?? (ms => Bun.sleep(ms));
		this.#log = options.log ?? (line => console.warn(line));
	}

	/**
	 * A place for a renewal whose new access token would live `lifetimeMs`, which may then ask its
	 * provider; none once `HELD_AT_MOST` renewals are held or under way, as each under way may yet
	 * have to be held, nor once the oldest held has waited for Key Vault longer than that token would
	 * live.
	 */
	admit(lifetimeMs: number): HoldPlace | undefined {
		if (this.#held.size + this.#places.size >= HELD_AT_MOST) return undefined;
		let oldest = this.#oldest();
		if (oldest !== undefined && this.#now() - oldest >= lifetimeMs) return undefined;
		let place = {};
		this.#places.add(place);
		return { release: () => this.#places.delete(place) };
	}

	/**
	 * Holds `value` until `store` stores it, or answers that its row is gone: tried again after 1 s,
	 * then after twice as long each time, up to a minute, while it answers `retry`. Logs one line as
	 * it begins. It takes over `place`, the renewal's, where it has one. As its process hands over
	 * (`handOver`), it is tried once more at once, and where that answers `retry` too, `letGo` ends
	 * what it holds, and it is let go of.
	 */
	async hold(
		value: HeldValue,
		store: () => Promise<HeldOutcome>,
		place?: HoldPlace,
		letGo?: () => Promise<void>,
	): Promise<"stored" | "gone" | "let go"> {
		let handedOver = Promise.withResolvers<void>();
		if (this.#handingOver) handedOver.resolve();
		let done = Promise.withResolvers<void>();
		let entry = { since: this.#now(), handOver: () => handedOver.resolve(), done: done.promise };
		this.#held.add(entry);
		place?.release();
		let { oldestSeconds } = this.status();
		let row = value.table === "web_sessions" ? `${value.row.slice(0, 8)}…` : value.row;
		this.#log(
			`chopin: holding a renewal of ${value.table} ${row} sealed under ${value.form} until Key Vault answers (${this.#held.size} held, oldest ${oldestSeconds} s)`,
		);
		try {
			for (let wait = FIRST_WAIT_MS;; wait = Math.min(wait * 2, LONGEST_WAIT_MS)) {
				let last = await Promise.race([
					this.#wait(wait).then(() => false),
					handedOver.promise.then(() => true),
				]);
				let outcome = await store().catch((): HeldOutcome => "retry");
				if (outcome !== "retry") return outcome;
				if (last) {
					this.#log(
						`chopin: handing over, let go of a renewal of ${value.table} ${row} sealed under ${value.form} that Key Vault didn't answer for`,
					);
					await letGo?.().catch(() => {});
					return "let go";
				}
			}
		} finally {
			this.#held.delete(entry);
			done.resolve();
		}
	}

	/**
	 * As its process hands over: each value held is tried once more at once, and let go of where it
	 * still can't be stored, as is each held from now on. Waits up to `withinMs` for them, and answers
	 * how many are still held then.
	 */
	async handOver(withinMs: number): Promise<number> {
		this.#handingOver = true;
		let held = [...this.#held];
		for (let entry of held) entry.handOver();
		let timer: ReturnType<typeof setTimeout> | undefined;
		await Promise.race([
			Promise.all(held.map(entry => entry.done)),
			new Promise<void>(resolve => {
				timer = setTimeout(resolve, withinMs);
			}),
		]);
		clearTimeout(timer);
		return this.#held.size;
	}

	/** How many values are held now, and how long the oldest has been, for the health answer. */
	status(): { count: number; oldestSeconds: number } {
		let oldest = this.#oldest();
		return {
			count: this.#held.size,
			oldestSeconds: oldest === undefined ? 0 : Math.floor((this.#now() - oldest) / 1_000),
		};
	}

	#oldest(): number | undefined {
		let oldest: number | undefined;
		for (let entry of this.#held) {
			if (oldest === undefined || entry.since < oldest) oldest = entry.since;
		}
		return oldest;
	}
}
