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
	/**
	 * The process can't go on: it stops now, and exits within `abandonExitMs` whatever its last steps
	 * do. During a hand-over already under way, nothing changes: that hand-over finishes.
	 */
	abandon(): void;
	/**
	 * The process lost the writer lease: as `abandon`, and a hand-over under way exits within
	 * `abandonExitMs` too, since another process may take the lease and nothing it saves would land.
	 */
	leaseLost(): void;
};

/**
 * The process's stop, started once: the first of `signal`, `abandon` and `leaseLost` decides how it
 * drains, and a later call never starts another. Only a stop the process can't go on from, or one
 * that lost the lease meanwhile, has a deadline.
 */
export function stopper(
	drain: (graceful: boolean) => Promise<void>,
	exit: (code: number) => void,
	timing: StopTiming,
	log: StopLog = console,
): Stopper {
	let started = false;
	let deadline: ReturnType<typeof setTimeout> | undefined;
	let exited = false;
	let leave = (code: number) => {
		if (exited) return;
		exited = true;
		clearTimeout(deadline);
		exit(code);
	};
	let arm = () => {
		if (deadline || exited) return;
		deadline = setTimeout(() => {
			log.error(
				`chopin: stopping took over ${
					timing.abandonExitMs / 1_000
				} s, so the process exits without the steps left`,
			);
			leave(1);
		}, timing.abandonExitMs);
		deadline.unref();
	};
	let start = (graceful: boolean) => {
		started = true;
		void drain(graceful).then(
			() => leave(0),
			err => {
				log.error("chopin: shutdown failed -", err);
				leave(1);
			},
		);
	};
	return {
		signal: () => {
			if (!started) start(true);
		},
		abandon: () => {
			if (started) return;
			arm();
			start(false);
		},
		leaseLost: () => {
			arm();
			if (!started) start(false);
		},
	};
}
