/**
 * Storage calls that answer within a deadline. A PostgreSQL that accepts connections but never
 * answers, as in a network partition or a failover, otherwise leaves a call waiting on its
 * connection indefinitely. Past the deadline, the call fails as unavailable, as if PostgreSQL had
 * refused the connection, so the request answers 503 with Retry-After. The call itself goes on: it
 * holds its pooled connection until PostgreSQL answers or the connection closes, and a write may
 * still land after the request has answered. At most the pool's size of such calls wait at once;
 * past that, a new call waits for a connection, and its deadline covers that wait too.
 */

import { StorageError } from "./errors";

/**
 * How many calls a store `answeringWithin` makes may be under way at once: far more than OAuth's
 * requests make at once while PostgreSQL answers.
 */
export const OUTSTANDING_CALLS = 64;

/**
 * What makes a store answer within `ms`: each of its calls, its sub-stores' included, settles by
 * then, and one still waiting fails as `StorageError` "unavailable". Each of a store's methods it
 * makes answers a promise, its own answer or its failure. Every store it makes shares one hang, which
 * begins as a call passes its deadline and ends only as one answers in time; its first late call is
 * logged once, with `what` named. During a hang only one call at a time is made, to learn whether
 * PostgreSQL answers again, until it answers or its deadline passes; any other fails as unavailable
 * at once, without being made. At most `outstanding` calls are under way at once, each until it
 * answers or its deadline passes. So few calls wait behind a hang, to land once PostgreSQL answers:
 * those under way as it began, and one more for each deadline that passes. Calls stuck since don't
 * keep a hang from ending, nor hold back the calls after it.
 */
export function answeringWithin(
	ms: number,
	what: string,
	outstanding = OUTSTANDING_CALLS,
): <T extends object>(store: T) => Answering<T> {
	let hanging = false;
	let probing = false;
	let underWay = 0;
	let late = () => new StorageError("unavailable", `${what} within ${ms / 1_000} s`);
	let within = <V>(call: () => unknown): Promise<V> => {
		if (underWay >= outstanding || (hanging && probing)) return Promise.reject(late());
		let probe = hanging;
		if (probe) probing = true;
		underWay++;
		let answer = Promise.resolve().then(call) as Promise<V>;
		// A call that answers after its deadline is dropped, its failure too. It counts as under way
		// until it answers or its deadline passes: a hang admits no more past that, and once one
		// answers in time, calls stuck since don't hold others back.
		let counted = true;
		let uncount = () => {
			if (counted) underWay--;
			counted = false;
		};
		answer.then(uncount, uncount);
		let timedOut = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let deadline = new Promise<never>((_, reject) => {
			timer = setTimeout(() => {
				timedOut = true;
				uncount();
				if (!hanging) {
					hanging = true;
					console.error(
						`chopin: ${what} within ${ms / 1_000} s; answering 503 with Retry-After until it does`,
					);
				}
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
	[K in keyof T]: T[K] extends (...args: never[]) => PromiseLike<unknown> ? T[K]
		: T[K] extends (...args: infer A) => infer R ? (...args: A) => Promise<R>
		: T[K] extends object ? Answering<T[K]>
		: T[K];
};
