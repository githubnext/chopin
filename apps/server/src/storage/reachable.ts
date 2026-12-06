import { StorageUnreachable } from "./errors";

export type ReachOptions = {
	/** Where the database is, as the log names it: its host and port, never its password. */
	where: string;
	/** The first pause between tries; each pause doubles, up to `longestMs`. */
	firstMs?: number;
	longestMs?: number;
	/** How often the log says the process is still waiting. */
	reminderMs?: number;
	log?: Pick<Console, "info" | "warn">;
};

/**
 * Runs `operation` until the database answers it: each time the database can't be reached, or
 * drops the connection, the process waits and runs it again. Any other failure is thrown at once.
 *
 * A process starting during a database failover waits for it here instead of exiting, so a
 * restart policy's backoff never adds to the outage, and it starts the moment the database
 * answers. A wrong host looks the same as one that is down, so the log names the host it tries.
 */
export async function untilReachable<T>(
	operation: () => Promise<T>,
	options: ReachOptions,
): Promise<T> {
	let { where, log = console } = options;
	let longest = options.longestMs ?? 2_000;
	let reminder = options.reminderMs ?? 30_000;
	let pause = options.firstMs ?? 250;
	let started = Date.now();
	let reminded = started;
	for (let tries = 1;; tries++) {
		try {
			let answered = await operation();
			if (tries > 1) {
				log.info(
					`chopin: the database at ${where} answered after ${
						seconds(Date.now() - started)
					} (${tries} tries)`,
				);
			}
			return answered;
		} catch (err) {
			if (!(err instanceof StorageUnreachable)) throw err;
			let now = Date.now();
			if (tries === 1) {
				log.warn(
					`chopin: can't reach the database at ${where} (${
						reason(err)
					}); trying again until it answers`,
				);
			} else if (now - reminded >= reminder) {
				reminded = now;
				log.warn(
					`chopin: still waiting for the database at ${where} after ${
						seconds(now - started)
					} (${tries} tries; ${reason(err)})`,
				);
			}
			await new Promise(resolve => setTimeout(resolve, pause));
			pause = Math.min(pause * 2, longest);
		}
	}
}

/** The database's host and port from its URL, for a log line: no user, no password. */
export function databaseHost(url: string): string {
	try {
		let parsed = new URL(url);
		return parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
	} catch {
		return "the configured URL";
	}
}

function reason(err: StorageUnreachable): string {
	return err.cause instanceof Error ? err.cause.message : err.message;
}

function seconds(ms: number): string {
	return `${Math.round(ms / 1_000)} s`;
}
