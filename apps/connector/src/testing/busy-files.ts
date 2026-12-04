import { spyOn } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import { sep } from "node:path";

/**
 * What Windows answers removing a file a launch still holds open: EBUSY for every removal of one of
 * `given`, or of anything in one, sync or not, until `restore`. `said` is what chopin says on
 * stderr meanwhile.
 */
export function busyRemoving(...given: string[]) {
	let paths = [...given];
	let busy = (target: fs.PathLike) =>
		paths.some(path => String(target) === path || String(target).startsWith(path + sep));
	let refused = (target: fs.PathLike) =>
		Object.assign(new Error(`EBUSY: resource busy or locked, rm '${String(target)}'`), {
			code: "EBUSY",
		});
	let rm = fsp.rm;
	let rmSync = fs.rmSync;
	let said: string[] = [];
	let spies = [
		spyOn(fsp, "rm").mockImplementation(async (target, options) => {
			if (busy(target)) throw refused(target);
			return rm(target, options);
		}),
		spyOn(fs, "rmSync").mockImplementation((target, options) => {
			if (busy(target)) throw refused(target);
			return rmSync(target, options);
		}),
		spyOn(console, "error").mockImplementation((...args: unknown[]) => {
			said.push(args.join(" "));
		}),
	];
	return {
		said,
		/** Removing these is refused too, from now on. */
		add(...more: string[]) {
			paths.push(...more);
		},
		restore() {
			for (let spy of spies) spy.mockRestore();
		},
	};
}
