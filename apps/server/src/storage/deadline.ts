/**
 * Storage calls that answer within a deadline. A PostgreSQL that accepts connections but never
 * answers, as in a network partition or a failover, otherwise leaves a call waiting on its
 * connection indefinitely. Past the deadline, the call fails as unavailable, as if PostgreSQL had
 * refused the connection, so the request answers 503 with Retry-After. The call itself goes on,
 * waiting for a pooled connection or running on one, until PostgreSQL answers or the connection
 * closes, and a write may still land after the request has answered. How many can is bounded by
 * `answeringWithin`'s own count of calls under way, not by the pool.
 */

import { StorageError } from "./errors";

/**
 * How many calls a store `answeringWithin` makes may be under way at once: far more than OAuth's
 * requests make at once while PostgreSQL answers.
 */
export const OUTSTANDING_CALLS = 64;

/**
 * How long a hang lasts before the connections a store's calls are made on are reopened
 * (`recycle`), and again after each reopening while it lasts.
 */
export const RECYCLE_AFTER_MS = 60_000;

/**
 * What makes a store answer within `ms`: each of its calls, its sub-stores' included, settles by
 * then, and one still waiting fails as `StorageError` "unavailable". Each of a store's methods it
 * makes answers a promise, its own answer or its failure. Every store it makes shares one hang, which
 * begins as a call passes its deadline and ends only as one answers in time; its first late call is
 * logged once, with `what` named. During a hang only one call at a time is made, to learn whether
 * PostgreSQL answers again, until it answers or its deadline passes; any other fails as unavailable
 * at once, without being made. At most `outstanding` calls are under way at once, each until it
 * answers, late ones included: no more than that can wait behind a hang to land once PostgreSQL
 * answers. While that many are stuck, every call fails as unavailable until some answer. With
 * `recycle`, which reopens the connections the calls are made on, failing those stuck on them, a
 * hang that has lasted `recycleAfterMs` reopens them, logged once with how long it has lasted, and
 * again each `recycleAfterMs` while it lasts: connections that stay stuck while the database answers
 * new ones, as the writer lease's own connection may, recover without a restart.
 */
export function answeringWithin(
	ms: number,
	what: string,
	outstanding = OUTSTANDING_CALLS,
	recycling?: { recycle: () => Promise<void>; recycleAfterMs?: number },
): <T extends object>(store: T) => Answering<T> {
	let hanging = false;
	let probing = false;
	let underWay = 0;
	// When this hang began, and when it last reopened the connections (or began), by the monotonic
	// clock; and the reopening under way.
	let began = 0;
	let since = 0;
	let reopening: Promise<void> | undefined;
	let late = () => new StorageError("unavailable", `${what} within ${ms / 1_000} s`);
	let reopen = () => {
		let now = performance.now();
		if (!recycling || !hanging || reopening) return;
		if (now - since < (recycling.recycleAfterMs ?? RECYCLE_AFTER_MS)) return;
		since = now;
		console.error(
			`chopin: ${what} for ${
				Math.round((now - began) / 100) / 10
			} s; reopening the connections its calls are made on`,
		);
		reopening = recycling.recycle().catch((err: unknown) => {
			console.error(
				`chopin: could not reopen the connections after ${what} -`,
				err instanceof Error ? err.message : String(err),
			);
		}).finally(() => {
			reopening = undefined;
		});
	};
	let within = <V>(call: () => unknown): Promise<V> => {
		if (underWay >= outstanding || (hanging && probing)) {
			reopen();
			return Promise.reject(late());
		}
		let probe = hanging;
		if (probe) probing = true;
		underWay++;
		let answer = Promise.resolve().then(call) as Promise<V>;
		// A call that answers after its deadline is dropped, its failure too. It is under way until it
		// answers: nothing that might still run once PostgreSQL answers goes uncounted.
		let settled = () => underWay--;
		answer.then(settled, settled);
		let timedOut = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let deadline = new Promise<never>((_, reject) => {
			timer = setTimeout(() => {
				timedOut = true;
				if (!hanging) {
					hanging = true;
					began = since = performance.now();
					console.error(
						`chopin: ${what} within ${ms / 1_000} s; answering 503 with Retry-After until it does`,
					);
				} else reopen();
				reject(late());
			}, ms);
		});
		return Promise.race([
			answer.then(value => {
				if (!timedOut) hanging = false;
				return value;
			}),
			deadline,
		]).finally(() => {
			clearTimeout(timer);
			// The next call may learn whether PostgreSQL answers again, however this one ends.
			if (probe) probing = false;
		});
	};
	let wrapped = new WeakMap<object, object>();
	let wrap = <V extends object>(target: V): Answering<V> => {
		let known = wrapped.get(target);
		if (known) return known as Answering<V>;
		let proxy = new Proxy(target, {
			get(object, key) {
				let value = Reflect.get(object, key, object) as unknown;
				if (typeof value === "function") {
					return (...args: unknown[]) =>
						within(() => (value as (...args: unknown[]) => unknown).apply(object, args));
				}
				return value && typeof value === "object" ? wrap(value) : value;
			},
		});
		wrapped.set(target, proxy);
		return proxy as unknown as Answering<V>;
	};
	return wrap;
}

/** A store `answeringWithin` made: each of its methods answers a promise, its sub-stores' too. */
export type Answering<T> = {
	[K in keyof T]: NonNullable<T[K]> extends (...args: never[]) => PromiseLike<unknown> ? T[K]
		: NonNullable<T[K]> extends (...args: infer A) => infer R
			? ((...args: A) => Promise<R>) | Extract<T[K], undefined>
		: T[K] extends object ? Answering<T[K]>
		: T[K];
};
