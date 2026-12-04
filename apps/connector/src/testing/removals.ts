import { spyOn } from "bun:test";
import * as fsp from "node:fs/promises";
import { sep } from "node:path";

/**
 * When chopin asked to remove each of `given`, itself or a folder it is in removed with everything
 * in it, from now until `restore`; the removal itself goes ahead. A timer never fires before its
 * time, so a test says a token was taken away no sooner than it expired by when that was asked for,
 * rather than by looking for its file at a fixed time a loaded machine can outlast.
 */
export function removals(...given: string[]) {
	let rm = fsp.rm;
	let asked: Array<{ path: string; at: number }> = [];
	let spy = spyOn(fsp, "rm").mockImplementation(async (target, options) => {
		let at = Date.now();
		let removing = String(target);
		for (let path of given) {
			if (path === removing || (options?.recursive && path.startsWith(`${removing}${sep}`))) {
				asked.push({ path, at });
			}
		}
		return rm(target, options);
	});
	return {
		asked,
		/** Those asked for before `time`. */
		before: (time: number) => asked.filter(({ at }) => at < time),
		restore() {
			spy.mockRestore();
		},
	};
}
