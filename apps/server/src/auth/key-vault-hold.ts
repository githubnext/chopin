/**
 * The values a process holds in its memory alone while Key Vault doesn't answer: each one a renewal
 * whose store an operator's retirement refused (its form was fenced), which can't be sealed again
 * under the form new values are sealed under until Key Vault answers. It is stored then, and its
 * custody record with it. Until then it is lost if its process stops, and its custody record keeps
 * the retirement from being certified. So a process holds at most `HELD_AT_MOST`, and asks no
 * provider for a renewal it might have to hold once it holds that many, or once Key Vault has gone
 * unanswered for longer than the renewal's token would live: the sign-in keeps the token it has.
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
	readonly #held = new Set<{ since: number }>();
	/** The renewals under way that may yet have to be held, each with its place. */
	readonly #places = new Set<object>();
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
	 * it begins. It takes over `place`, the renewal's, where it has one.
	 */
	async hold(
		value: HeldValue,
		store: () => Promise<HeldOutcome>,
		place?: HoldPlace,
	): Promise<"stored" | "gone"> {
		let entry = { since: this.#now() };
		this.#held.add(entry);
		place?.release();
		let { oldestSeconds } = this.status();
		let row = value.table === "web_sessions" ? `${value.row.slice(0, 8)}…` : value.row;
		this.#log(
			`chopin: holding a renewal of ${value.table} ${row} sealed under ${value.form} until Key Vault answers (${this.#held.size} held, oldest ${oldestSeconds} s)`,
		);
		try {
			for (let wait = FIRST_WAIT_MS;; wait = Math.min(wait * 2, LONGEST_WAIT_MS)) {
				await this.#wait(wait);
				let outcome = await store().catch((): HeldOutcome => "retry");
				if (outcome !== "retry") return outcome;
			}
		} finally {
			this.#held.delete(entry);
		}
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
