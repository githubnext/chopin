import { randomBytes } from "node:crypto";
import { closeSync, fchmodSync, fsyncSync, openSync, renameSync, writeSync } from "node:fs";
import { open, rename } from "node:fs/promises";
import { removeQuietly, removeQuietlySync } from "./background";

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
		// What failed is what is said: closing or removing the file it made after that never is.
		try {
			try {
				fchmodSync(file, 0o600);
				writeSync(file, text);
				fsyncSync(file);
			} catch (error) {
				try {
					closeSync(file);
				} catch { /* The write's failure is the one. */ }
				throw error;
			}
			// A close that fails after the write may have lost it.
			closeSync(file);
			renameSync(temporary, path);
		} catch (error) {
			removeQuietlySync(temporary);
			throw error;
		}
		return;
	}
}

/** `writeWhole`, without holding up what else chopin does while the disk catches up. */
export async function writeWholeLater(path: string, text: string) {
	for (;;) {
		let temporary = `${path}.${randomBytes(8).toString("hex")}.tmp`;
		let file;
		try {
			file = await open(temporary, "wx", 0o600);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
			throw error;
		}
		try {
			try {
				await file.chmod(0o600);
				await file.writeFile(text);
				await file.sync();
			} catch (error) {
				await file.close().catch(() => {});
				throw error;
			}
			await file.close();
			await rename(temporary, path);
		} catch (error) {
			await removeQuietly(temporary);
			throw error;
		}
		return;
	}
}
