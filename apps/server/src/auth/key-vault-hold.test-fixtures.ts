import { KeyVaultHold } from "./key-vault-hold";

/**
 * A hold whose waits pass only as the test lets them, one at a time. `step` lets the next wait pass
 * and returns once the hold has acted on it: it asked to wait again, as a store that answers
 * `retry` makes it, or it holds the value no more, stored, gone or let go of. It waits on no clock,
 * so a store that is slow to seal, as on a loaded machine, is still done when `step` returns.
 */
export function steppedHold() {
	let waits: Array<() => void> = [];
	let acting: Array<() => void> = [];
	let acted = () => {
		for (let resolve of acting.splice(0)) resolve();
	};
	let nextAct = () => new Promise<void>(resolve => acting.push(resolve));
	let hold = new KeyVaultHold({
		wait: () =>
			new Promise<void>(resolve => {
				waits.push(resolve);
				acted();
			}),
		log: () => {},
	});
	let holding = hold.hold.bind(hold);
	hold.hold = async (...args) => {
		try {
			return await holding(...args);
		} finally {
			acted();
		}
	};
	let step = async () => {
		while (waits.length === 0) await nextAct();
		let done = nextAct();
		waits.shift()!();
		await done;
	};
	return { hold, step };
}
