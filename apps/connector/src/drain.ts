import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { connectors, type StartProbe } from "./workspace";
import { every } from "./background";

/**
 * Where `chopin service drain` asks the connector that holds the state directory to drain: the
 * file names that connector's process, so a drain lasts until it restarts, as an update restarts
 * it. The next connector, another process, is not asked.
 */
export function drainFile(directory: string) {
	return join(directory, "drain");
}

/**
 * Call `drain` once the drain request names this process. Returns a function that stops watching.
 * A check whose read comes back after another check heard the request, or after watching stopped
 * (a disk slower than the interval), calls nothing.
 */
export function onDrainRequest(directory: string, drain: () => void, intervalMs = 1000) {
	let file = drainFile(directory);
	let watching = true;
	let stop = () => {
		watching = false;
		clearInterval(timer);
	};
	let timer = every("check for a drain request", intervalMs, async () => {
		let pid = await readFile(file, "utf8").catch(() => "");
		if (watching && pid.trim() === String(process.pid)) {
			stop();
			drain();
		}
	});
	timer.unref?.();
	return stop;
}

/** `chopin service drain --wait` timed out with launches still running: try again later (EX_TEMPFAIL). */
export const DRAIN_TIMED_OUT = 75;

/**
 * Asks the connector running for `directory` to drain: finish what runs, take nothing new. With
 * `waitMs`, waits until it runs nothing (or has stopped), resolving 0, or `DRAIN_TIMED_OUT` once
 * the time runs out; `Infinity` waits as long as it takes. `say` hears what happens.
 */
export async function requestDrain(
	directory: string,
	options: {
		waitMs?: number;
		say: (line: string) => void;
		intervalMs?: number;
		probe?: StartProbe;
		now?: () => number;
	},
): Promise<number> {
	let now = options.now ?? Date.now;
	let held = (await connectors(directory, options.probe)).find(item => item.running);
	if (!held) {
		options.say(`No chopin connector runs for ${directory}, so nothing runs there to drain.`);
		return 0;
	}
	await writeFile(drainFile(directory), `${held.pid}\n`, { mode: 0o600 });
	options.say(
		`Asked chopin (process ${held.pid}) to drain: it finishes what runs and takes nothing new, `
			+ "until it restarts.",
	);
	if (options.waitMs === undefined) return 0;
	let until = now() + options.waitMs;
	let said = "";
	for (;;) {
		let current = (await connectors(directory, options.probe)).find(item =>
			item.pid === held.pid && item.running
		);
		if (!current) {
			options.say(`chopin (process ${held.pid}) stopped, so nothing runs there.`);
			await rm(drainFile(directory), { force: true });
			return 0;
		}
		let draining = current.draining;
		if (draining && draining.runs === 0 && draining.planners === 0) {
			options.say("Drained: nothing runs there now.");
			return 0;
		}
		if (draining) {
			let left = `Waiting for ${count(draining.runs, "run")} and ${
				count(draining.planners, "Planner")
			} to end.`;
			if (left !== said) options.say(left);
			said = left;
		}
		if (now() >= until) {
			options.say(
				"Still running when the wait ran out; the drain goes on. Run this again to wait longer.",
			);
			return DRAIN_TIMED_OUT;
		}
		await Bun.sleep(options.intervalMs ?? 1000);
	}
}

function count(value: number, noun: string) {
	return `${value} ${noun}${value === 1 ? "" : "s"}`;
}
