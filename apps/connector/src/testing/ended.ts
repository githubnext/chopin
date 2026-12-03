/**
 * The credentials a test's fake Chopin or GitHub was told to revoke or end, and a wait for some of
 * them. A run revokes and ends what it held as it stops, and what a request on its way brings back
 * after, without waiting for any of it, so a test waits for those ends themselves rather than for
 * a fixed time a loaded machine can outlast.
 */
export function ended(said: string, withinMs = 10_000) {
	let values: string[] = [];
	let heard = new Set<() => void>();
	return {
		values,
		/** Records `value` as revoked or ended. */
		add(value: string) {
			values.push(value);
			for (let each of heard) each();
		},
		/** Resolves once every one of `expected` is in, or fails after `withinMs` naming the rest. */
		of(expected: string[]) {
			let missing = () => expected.filter(value => !values.includes(value));
			return new Promise<void>((resolve, reject) => {
				let check = () => {
					if (missing().length) return;
					heard.delete(check);
					clearTimeout(timer);
					resolve();
				};
				let timer = setTimeout(() => {
					heard.delete(check);
					reject(
						new Error(
							`${missing().length} of ${expected.length} ${said} within ${withinMs / 1000} s: `
								+ missing().join(", "),
						),
					);
				}, withinMs);
				heard.add(check);
				check();
			});
		},
	};
}
