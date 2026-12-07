import { ACCESS_CACHE_MS } from "../github/client";
import { TwoClockMoment } from "../two-clocks";

/**
 * How old what GitHub said of a socket's person's access to its repository may be, at most, while
 * the socket relies on it, by both the wall and the monotonic clock; and how often a socket asks
 * again.
 */
export const ACCESS_RECHECK_MS = 60_000;

/**
 * How long a socket relies on an answer, counted from just before it asked: the answer may come
 * from the GitHub client's own copy, up to `ACCESS_CACHE_MS` old by then, so the two together never
 * rely on one older than `ACCESS_RECHECK_MS`.
 */
const RELIED_ON_MS = ACCESS_RECHECK_MS - ACCESS_CACHE_MS;

/**
 * What `ask` answers of a socket's access now, with when it was asked. An answer that arrives too
 * late to be relied on at all, as across a suspend while it was asked, is no answer: undefined.
 */
export async function askAccess<T>(
	ask: () => Promise<T>,
): Promise<{ value: T; asked: TwoClockMoment } | undefined> {
	let asked = new TwoClockMoment();
	let value = await ask();
	return accessHolds(asked) ? { value, asked } : undefined;
}

/** Whether a socket may still rely on the answer it asked for at `asked` (`askAccess`). */
export function accessHolds(asked: TwoClockMoment): boolean {
	return asked.left(RELIED_ON_MS) > 0;
}
