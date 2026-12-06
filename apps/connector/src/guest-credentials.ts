import {
	closeSync,
	constants,
	fstatSync,
	type FSWatcher,
	lstatSync,
	openSync,
	readdirSync,
	readSync,
	watch,
} from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { background, every } from "./background";
import { MAX_FILE } from "./guest-protocol";
import { SandboxRefused } from "./sandbox";

/**
 * A guest launch's credential files: what the connector keeps for the launch in its own token folder
 * on the host, copied into the launch's folder on the guest's tmpfs through the launcher, and kept the
 * same there as the host renews or removes them. Nothing of the host's file system is shared with the
 * guest: only these bytes cross, by name.
 */

/**
 * The most bytes one credential file may hold, as the launcher takes one in a `put` (`MAX_FILE`),
 * and the most files a launch may have.
 */
export const MAX_CREDENTIAL_BYTES = MAX_FILE;
export const MAX_CREDENTIALS = 32;

/** A credential file's name, as the launcher takes one: a plain file name, never a path. */
const NAME = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}$/;

/**
 * A file the connector is still writing (see `writeOwn`): `<name>.<pid>.tmp`, a regular file that
 * takes its real name once written. That suffix is reserved for it.
 */
const WRITING = /^(.+)\.\d+\.tmp$/;

/**
 * The credential files in `folder`, the connector's own token folder for a launch: each a regular
 * file of its own, read without following a link, at most `MAX_CREDENTIAL_BYTES`, by name. The folder
 * must be a private folder of the connector's own. Anything else refuses the launch, naming what.
 */
export function readCredentials(folder: string): Map<string, Buffer> {
	let refuse = (what: string) => {
		throw new SandboxRefused(
			`Not run: ${what}, so its credentials can't be handed to its guest machine.`,
		);
	};
	let entry;
	try {
		entry = lstatSync(folder);
	} catch {
		return refuse(`the launch's token folder ${folder} can't be read`);
	}
	if (
		!entry.isDirectory() || (process.getuid && entry.uid !== process.getuid())
		|| (entry.mode & 0o077) !== 0
	) {
		refuse(`the launch's token folder ${folder} isn't a private folder of the connector's own`);
	}
	let files = new Map<string, Buffer>();
	for (let name of readdirSync(folder)) {
		let writing = WRITING.exec(name);
		if (writing) {
			// Only a regular file being written under a credential's name is passed over.
			let entry = lstatSync(join(folder, name), { throwIfNoEntry: false });
			if (!entry) continue;
			if (entry.isFile() && NAME.test(writing[1]!)) continue;
			refuse(`${join(folder, name)} isn't a credential file being written`);
		}
		if (!NAME.test(name)) refuse(`${join(folder, name)} isn't named as a credential file is`);
		if (files.size >= MAX_CREDENTIALS) refuse(`${folder} holds more than ${MAX_CREDENTIALS} files`);
		let path = join(folder, name);
		let fd: number;
		try {
			fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		} catch (error) {
			// Gone since the folder was read: the next copy leaves it out.
			if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
			return refuse(`${path} isn't a file of its own`);
		}
		try {
			let stat = fstatSync(fd);
			if (!stat.isFile()) refuse(`${path} isn't a regular file`);
			// The connector's own, under this one name only: no file another user made or linked here.
			if ((process.getuid && stat.uid !== process.getuid()) || stat.nlink !== 1) {
				refuse(`${path} isn't a file of the connector's own under this name only`);
			}
			if (stat.size > MAX_CREDENTIAL_BYTES) {
				refuse(`${path} is larger than ${MAX_CREDENTIAL_BYTES} bytes`);
			}
			let data = Buffer.alloc(stat.size);
			let read = 0;
			while (read < data.length) {
				let got = readSync(fd, data, read, data.length - read, read);
				if (got === 0) break;
				read += got;
			}
			files.set(name, data.subarray(0, read));
		} finally {
			closeSync(fd);
		}
	}
	return files;
}

/** What a mirror asks of the guest's launcher, on one connection, each answered before the next. */
export type CredentialLauncher = {
	put(launch: string, name: string, data: Uint8Array): Promise<void>;
	/** Takes the file away; false where there was none. */
	remove(launch: string, name: string): Promise<boolean>;
};

/** How often the token folder is compared with what the guest has, besides each change it hears of. */
const MIRROR_EVERY_MS = 5_000;

/**
 * Keeps launch `launch`'s credential files in its guest the same as the latest state of the host token
 * folder `folder`: a file written there (a renewal) is put again, and one removed there (a revoke) is
 * removed there, one request at a time, at each change the folder reports and every few seconds.
 * Changes close together may reach the guest as one: what it copies is the folder as it is then, not
 * each step on the way. The first copy is made, and made again for any change heard meanwhile, before
 * it returns, so the launch starts with its credentials as they are. A copy that fails, or a folder
 * that turns into something it can't read, ends the mirror and says so through `failed`, once: the
 * launch must end, as when its credentials lapse.
 */
export async function mirrorCredentials(options: {
	folder: string;
	launch: string;
	launcher: CredentialLauncher;
	failed: (error: Error) => void;
	/** For tests: what hears of changes, and what repeats. */
	watchFolder?: (folder: string, changed: () => void) => { close(): void };
	repeat?: (run: () => void) => () => void;
}): Promise<{ stop(): Promise<void> }> {
	let { folder, launch, launcher } = options;
	/** What the guest has, by name: each file's SHA-256. */
	let sent = new Map<string, string>();
	let stopped = false;
	let ended = false;
	let syncing: Promise<void> | undefined;
	let again = false;
	let sync = async () => {
		let now = readCredentials(folder);
		for (let [name, data] of now) {
			let digest = createHash("sha256").update(data).digest("hex");
			if (sent.get(name) === digest) continue;
			await launcher.put(launch, name, data);
			sent.set(name, digest);
		}
		for (let name of sent.keys()) {
			if (now.has(name)) continue;
			await launcher.remove(launch, name);
			sent.delete(name);
		}
	};
	let fail = (error: unknown) => {
		if (ended) return;
		ended = true;
		stopWatching();
		options.failed(error instanceof Error ? error : new Error(String(error)));
	};
	/** One copy at a time; a change heard meanwhile is copied once that one is over. */
	let request = (): Promise<void> => {
		if (stopped || ended) return Promise.resolve();
		if (syncing) {
			again = true;
			return syncing;
		}
		let current: Promise<void> | undefined;
		current = (async () => {
			await Promise.resolve();
			try {
				for (;;) {
					again = false;
					await sync();
					if (!again || stopped || ended) break;
				}
			} catch (error) {
				fail(error);
			} finally {
				if (syncing === current) syncing = undefined;
			}
		})();
		syncing = current;
		return current;
	};
	// Heard from before the first copy, so a change made while it is under way is copied too.
	let heard = false;
	let first = true;
	let watcher = (options.watchFolder ?? watchFolder)(folder, () => {
		if (first) {
			heard = true;
			return;
		}
		background("copy a launch's renewed credentials to its guest", request());
	});
	// The launch starts with what the folder holds then, or doesn't start.
	try {
		do {
			heard = false;
			await sync();
		} while (heard);
	} catch (error) {
		watcher.close();
		throw error;
	}
	first = false;
	let stopRepeat = (options.repeat ?? (run => {
		let timer = every("compare a launch's credentials with its guest's", MIRROR_EVERY_MS, run);
		timer.unref?.();
		return () => clearInterval(timer);
	}))(() => {
		background("compare a launch's credentials with its guest's", request());
	});
	let stopWatching = () => {
		watcher.close();
		stopRepeat();
	};
	return {
		async stop() {
			stopped = true;
			stopWatching();
			await syncing;
		},
	};
}

/** Hears of changes in `folder`. */
function watchFolder(folder: string, changed: () => void) {
	let watcher: FSWatcher = watch(folder, { persistent: false }, () => changed());
	watcher.on("error", () => changed());
	return watcher;
}
