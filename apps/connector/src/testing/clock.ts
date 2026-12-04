import { jest } from "bun:test";

/**
 * Moves jest's fake clock on by `ms`, a millisecond at a time, and lets what each timer that came
 * due started (its awaits, and the timers those set) finish before the clock moves again. Bun's
 * `advanceTimersByTime` alone runs those awaits only while the test hasn't itself awaited real work
 * yet; a turn of the real event loop runs them every time.
 */
export async function pass(ms: number) {
	for (let step = 0; step < ms; step++) {
		jest.advanceTimersByTime(1);
		await new Promise(resolve => setImmediate(resolve));
	}
}
