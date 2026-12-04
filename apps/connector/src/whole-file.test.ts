import { afterEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { busyRemoving } from "./testing/busy-files";
import { writeWhole, writeWholeLater } from "./whole-file";

let cleanup: Array<() => unknown> = [];
afterEach(() => {
	for (let step of cleanup.splice(0).toReversed()) step();
});

/** A folder of its own, and in it `state.json`, which a folder of the same name stands in for. */
function blocked() {
	let folder = mkdtempSync(join(tmpdir(), "chopin-whole-"));
	cleanup.push(() => rmSync(folder, { recursive: true, force: true }));
	let path = join(folder, "state.json");
	mkdirSync(path);
	writeFileSync(join(path, "kept"), "");
	return { folder, path };
}

test("a write whose rename fails says the rename's failure, never that of removing what it left", async () => {
	for (let write of [writeWhole, writeWholeLater]) {
		let { folder, path } = blocked();
		let busy = busyRemoving(folder);
		cleanup.push(() => busy.restore());
		let failed = await Promise.resolve().then(() => write(path, "{}")).catch(error => error);
		busy.restore();
		expect((failed as NodeJS.ErrnoException).code).not.toBe("EBUSY");
		expect((failed as NodeJS.ErrnoException).syscall).toBe("rename");
		let left = readdirSync(folder).find(name => name.endsWith(".tmp"))!;
		expect(busy.said).toContain(
			`chopin couldn't remove ${join(folder, left)} (EBUSY: resource busy or locked, rm '${
				join(folder, left)
			}'), and left it.`,
		);
	}
});

test("a write that fails says its own failure, never that of closing or removing the file it made", () => {
	let folder = mkdtempSync(join(tmpdir(), "chopin-whole-"));
	cleanup.push(() => rmSync(folder, { recursive: true, force: true }));
	let path = join(folder, "state.json");
	writeFileSync(path, "before");
	let busy = busyRemoving(folder);
	cleanup.push(() => busy.restore());
	let writes = spyOn(fs, "writeSync").mockImplementation(() => {
		throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
	});
	cleanup.push(() => writes.mockRestore());
	let close = fs.closeSync;
	let closes = spyOn(fs, "closeSync").mockImplementation(file => {
		close(file);
		throw Object.assign(new Error("EIO: i/o error, close"), { code: "EIO" });
	});
	cleanup.push(() => closes.mockRestore());
	expect(() => writeWhole(path, "after")).toThrow("ENOSPC: no space left on device, write");
	closes.mockRestore();
	writes.mockRestore();
	busy.restore();
	expect(readFileSync(path, "utf8")).toBe("before");
});
