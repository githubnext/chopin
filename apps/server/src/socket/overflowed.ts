import { REFUSAL_HEADER } from "@chopin/protocol/restart";

/**
 * A tab, as the server can tell one across its reconnects: the person and the sign-in it connects as, the document, the
 * build of its page (the socket's `build`, `buildOf`), and, from a page that names it, the page load (`page`,
 * `pageOf`). Every socket gets a new id, so a page reloaded is told apart by its page load, or, from a page older than
 * that, by a newer build.
 */
export type Tab = {
	principalId: string;
	sessionId: string;
	room: string;
	build?: string | undefined;
	/** The page load (`pageOf`), which a page sends from its build on, so its reload is another tab. */
	page?: string | undefined;
};

/** How long a tab whose socket sent more than the intake holds is turned away, after its last such socket. */
const COOL_OFF_MS = 60_000;
/** The most tabs kept: past it, the one that sent too much longest ago is let go first. */
const COOL_OFF_TABS = 10_000;
/** The most tabs kept of one person, so one person can't fill the list everyone shares. */
const COOL_OFF_TABS_A_PERSON = 8;

/**
 * A page's build as the server keeps it: the path of the entry script its page loads (`/assets/<name>.js`), at most 128
 * characters; anything else is no build. The socket's `build` comes from the page, so nothing longer or stranger is
 * kept.
 */
export function buildOf(raw: string | null | undefined): string | undefined {
	return raw && raw.length <= 128 && /^\/assets\/[\w-]+(?:\.[\w-]+)*\.js$/.test(raw)
		? raw
		: undefined;
}

/** A page load as the server keeps it: the 16 hex characters a page names it by; anything else is none. */
export function pageOf(raw: string | null | undefined): string | undefined {
	return raw && /^[0-9a-f]{16}$/.test(raw) ? raw : undefined;
}

function keyOf(tab: Tab): string {
	return JSON.stringify([
		tab.principalId,
		tab.sessionId,
		tab.room,
		tab.build ?? null,
		tab.page ?? null,
	]);
}

/**
 * The tabs whose socket the intake closed for sending more than it holds (4429), each turned away for a while. The
 * intake holds a socket's frames while the document opens. A page from before the editor paced its backlog sends the
 * same frames again on each reconnect, every half second; turned away with an answer to try again later, its
 * connection waits longer each time (up to 15 s) and keeps its edits, and lands them once the document is open when it
 * comes back.
 *
 * Keyed by the tab's person and sign-in as admission checked them, so no one can have another person's tab turned
 * away. Bounded in all and for each person, oldest first, and timed by the monotonic clock.
 */
export class Overflowed {
	readonly #tabs = new Map<string, { principalId: string; until: number }>();
	/** Each person's kept tabs, oldest first, as `#tabs` keeps them. */
	readonly #people = new Map<string, Set<string>>();
	readonly #limit: number;
	readonly #ms: number;
	readonly #now: () => number;

	constructor(options: { limit?: number; ms?: number; now?: () => number } = {}) {
		this.#limit = options.limit ?? COOL_OFF_TABS;
		this.#ms = options.ms ?? COOL_OFF_MS;
		this.#now = options.now ?? (() => performance.now());
	}

	/** How many tabs are kept, some of them perhaps past their time and not yet let go. */
	get size(): number {
		return this.#tabs.size;
	}

	/** The tab's socket sent more than the intake holds: turn it away for the next `ms`. */
	add(tab: Tab): void {
		let key = keyOf(tab);
		// Taken out first, so the order of the maps is the order of the latest overflows.
		this.#remove(key);
		this.#tabs.set(key, { principalId: tab.principalId, until: this.#now() + this.#ms });
		let mine = this.#people.get(tab.principalId) ?? new Set<string>();
		this.#people.set(tab.principalId, mine.add(key));
		for (let oldest of mine) {
			if (mine.size <= COOL_OFF_TABS_A_PERSON) break;
			this.#remove(oldest);
		}
		for (let oldest of this.#tabs.keys()) {
			if (this.#tabs.size <= this.#limit) break;
			this.#remove(oldest);
		}
	}

	#remove(key: string): void {
		let entry = this.#tabs.get(key);
		if (!entry) return;
		this.#tabs.delete(key);
		let mine = this.#people.get(entry.principalId);
		mine?.delete(key);
		if (mine?.size === 0) this.#people.delete(entry.principalId);
	}

	/** How long the tab is still turned away, in ms, or nothing; one whose time has passed is let go. */
	left(tab: Tab): number | undefined {
		let key = keyOf(tab);
		let entry = this.#tabs.get(key);
		if (!entry) return undefined;
		let left = entry.until - this.#now();
		if (left > 0) return left;
		this.#remove(key);
		return undefined;
	}
}

/**
 * The answer to a socket from a tab that is turned away (`Overflowed`), or nothing: 503, to try again after the time
 * left. Every page's connection tries a 503 again later, waiting longer each time, and keeps what it hasn't sent: none
 * is told to reload, which would lose those edits.
 */
export function cooling(overflowed: Overflowed, tab: Tab): Response | undefined {
	let left = overflowed.left(tab);
	if (left === undefined) return undefined;
	let seconds = Math.ceil(left / 1000);
	return new Response(
		`This tab sent more than Chopin takes at once while its document opens. It can connect again in ${seconds} s.`,
		{
			status: 503,
			headers: {
				[REFUSAL_HEADER]: "1",
				"cache-control": "no-store",
				"retry-after": String(seconds),
			},
		},
	);
}
