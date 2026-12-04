import { randomBytes } from "node:crypto";
import { closeSync, fchmodSync, fsyncSync, openSync, renameSync, rmSync, writeSync } from "node:fs";

/**
 * Writes `text` to `path` whole, or leaves what was there: into a new file beside it, private to
 * its user, flushed to the disk, then renamed over `path`. A chopin stopped at any point leaves
 * `path` as it was or as written, never empty or half written. The new file is made at a random
 * name, never opened: one there already, as anyone who could write there may have put to read what
 * goes into it, is passed over for another name.
 */
export function writeWhole(path: string, text: string) {
	for (;;) {
		let temporary = `${path}.${randomBytes(8).toString("hex")}.tmp`;
		let file: number;
		try {
			file = openSync(temporary, "wx", 0o600);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
			throw error;
		}
		try {
			try {
				fchmodSync(file, 0o600);
				writeSync(file, text);
				fsyncSync(file);
			} finally {
				closeSync(file);
			}
			renameSync(temporary, path);
		} catch (error) {
			rmSync(temporary, { force: true });
			throw error;
		}
		return;
	}
}
