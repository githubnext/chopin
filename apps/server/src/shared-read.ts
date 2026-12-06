/**
 * One read in flight per key: a caller asking for a key while its read runs shares that read's
 * answer, or its failure. One asking once it has finished reads again, so nothing is kept longer
 * than the read takes.
 */
export function sharedRead<T>(
	reads: Map<string, Promise<T>>,
	key: string,
	read: () => Promise<T>,
): Promise<T> {
	let running = reads.get(key);
	if (running) return running;
	let started = read().finally(() => {
		if (reads.get(key) === started) reads.delete(key);
	});
	reads.set(key, started);
	return started;
}
