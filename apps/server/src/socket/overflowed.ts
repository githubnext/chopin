import { RELOAD_REQUIRED } from "@chopin/protocol/restart";

import { TOO_FAST } from "../plan/service";

/**
 * A tab, as the server can tell one across its reconnects: the person and the sign-in it connects as, the document, and
 * the build of its page (the socket's `build`). A page names no tab of its own, and every socket gets a new id.
 */
export type Tab = {
	principalId: string;
	sessionId: string;
	room: string;
	build?: string | undefined;
};

/** How long a tab whose socket sent more than the intake holds is refused, after its last such socket. */
const COOL_OFF_MS = 60_000;
/** The most tabs kept: past it, the one that sent too much longest ago is let go first. */
const COOL_OFF_TABS = 10_000;

/**
 * The status of the refusal. Any 4xx Chopin marks as its own ends a page's reconnecting, old or new
 * (`refusalOf` in apps/web), and the page shows `RELOAD_REQUIRED`.
 */
const RELOAD_STATUS = 409;

function keyOf(tab: Tab): string {
	return JSON.stringify([tab.principalId, tab.sessionId, tab.room, tab.build ?? null]);
}

/**
 * The tabs whose socket the intake closed for sending more than it holds, each refused for a while. The intake holds
 * a socket's frames while the document opens and closes a socket with more waiting (4429). A page from before the
 * editor paced its backlog sends the same frames again on each reconnect, every half second; refused, its connection
 * stops trying and asks for a reload, which brings a page that paces it.
 *
 * Keyed by the tab's person and sign-in as admission checked them, so no one can have another person's tab refused.
 * Bounded, oldest first, and by the monotonic clock.
 */
export class Overflowed {
	readonly #until = new Map<string, number>();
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
		return this.#until.size;
	}

	/** The tab's socket sent more than the intake holds: refuse it for the next `ms`. */
	add(tab: Tab): void {
		let key = keyOf(tab);
		// Taken out first, so the order of the map is the order of the latest overflows.
		this.#until.delete(key);
		this.#until.set(key, this.#now() + this.#ms);
		for (let oldest of this.#until.keys()) {
			if (this.#until.size <= this.#limit) break;
			this.#until.delete(oldest);
		}
	}

	/** Whether the tab is refused now; one whose time has passed is let go. */
	refuses(tab: Tab): boolean {
		let key = keyOf(tab);
		let until = this.#until.get(key);
		if (until === undefined) return false;
		if (this.#now() < until) return true;
		this.#until.delete(key);
		return false;
	}
}

/**
 * The intake refused one of this socket's frames: its tab is refused for a while, and the socket is closed as one
 * sending too fast. Logged by count, never by who.
 */
export function tooFast(
	ws: { data: Tab; close(code: number, reason: string): void },
	overflowed: Overflowed,
): void {
	overflowed.add(ws.data);
	console.warn(
		`chopin: a socket sent more than the server takes while a document opens; its tab is asked to reload (${overflowed.size} such tab(s) in the last minute or so)`,
	);
	ws.close(TOO_FAST, "frames too fast");
}

/** The refusal of a socket from a tab that is cooling off (`Overflowed`), or nothing. */
export function cooling(
	overflowed: Overflowed,
	tab: Tab,
): { status: number; reason: string } | undefined {
	return overflowed.refuses(tab) ? { status: RELOAD_STATUS, reason: RELOAD_REQUIRED } : undefined;
}
