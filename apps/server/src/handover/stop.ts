export type StopTiming = {
	/**
	 * How long a process that can't go on gives its last steps before it exits anyway: a database that
	 * stopped answering without closing the connection holds a query for minutes, and the next process,
	 * or this one restarted, would wait for it.
	 */
	abandonExitMs: number;
};

export type StopLog = { error(message: string, ...rest: unknown[]): void };

export type Stopper = {
	/** The process was asked to stop: it hands over, waiting for what runs, as long as that takes. */
	signal(): void;
	/** The process can't go on: it stops now, and exits within `abandonExitMs` whatever its last steps do. */
	abandon(): void;
};

/**
 * The process's stop, started once: the first of `signal` and `abandon` decides how it drains, and a
 * later call changes nothing. So a process that can't go on while it hands over finishes that
 * hand-over, as it always did, and only a stop that `abandon` started has a deadline.
 */
export function stopper(
	drain: (graceful: boolean) => Promise<void>,
	exit: (code: number) => void,
	timing: StopTiming,
	log: StopLog = console,
): Stopper {
	let started = false;
	let stop = (graceful: boolean) => {
		if (started) return;
		started = true;
		let deadline = graceful ? undefined : setTimeout(() => {
			log.error(
				`chopin: stopping took over ${
					timing.abandonExitMs / 1_000
				} s, so the process exits without the steps left`,
			);
			exit(1);
		}, timing.abandonExitMs);
		deadline?.unref();
		void drain(graceful).then(
			() => {
				clearTimeout(deadline);
				exit(0);
			},
			err => {
				clearTimeout(deadline);
				log.error("chopin: shutdown failed -", err);
				exit(1);
			},
		);
	};
	return { signal: () => stop(true), abandon: () => stop(false) };
}
