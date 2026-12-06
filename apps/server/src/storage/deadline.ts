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
 * What makes a store answer within `ms`: each of its calls, its sub-stores' included, settles by
 * then, and one still waiting fails as `StorageError` "unavailable". Every store it makes shares one
 * hang: its first late call is logged once, with `what` named, and a call answered in time ends it.
 */
export function answeringWithin(ms: number, what: string): <T extends object>(store: T) => T {
	let hanging = false;
	let within = <V>(answer: Promise<V>): Promise<V> => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		let late = new Promise<never>((_, reject) => {
			timer = setTimeout(() => {
				if (!hanging) {
					hanging = true;
					console.error(
						`chopin: ${what} within ${ms / 1_000} s; answering 503 with Retry-After until it does`,
					);
				}
				reject(new StorageError("unavailable", `PostgreSQL didn't answer within ${ms / 1_000} s`));
			}, ms);
		});
		// A call that answers after its deadline is dropped, its failure too.
		answer.catch(() => {});
		return Promise.race([
			answer.then(value => {
				hanging = false;
				return value;
			}),
			late,
		]).finally(() => clearTimeout(timer));
	};
	let wrapped = new WeakMap<object, object>();
	let wrap = <V extends object>(target: V): V => {
		let known = wrapped.get(target);
		if (known) return known as V;
		let proxy = new Proxy(target, {
			get(object, key) {
				let value = Reflect.get(object, key, object) as unknown;
				if (typeof value === "function") {
					return (...args: unknown[]) => {
						let result = (value as (...args: unknown[]) => unknown).apply(object, args);
						return typeof (result as PromiseLike<unknown> | undefined)?.then === "function"
							? within(Promise.resolve(result))
							: result;
					};
				}
				return value && typeof value === "object" ? wrap(value) : value;
			},
		});
		wrapped.set(target, proxy);
		return proxy;
	};
	return wrap;
}
