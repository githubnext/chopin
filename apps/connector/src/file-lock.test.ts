import { afterEach, expect, test } from "bun:test";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearLeftovers, holdLock, tryLock } from "./file-lock";

let folders: string[] = [];
let children: ChildProcess[] = [];
afterEach(() => {
	for (let child of children.splice(0)) child.kill();
	for (let folder of folders.splice(0).toReversed()) {
		chmodSync(folder, 0o700);
		rmSync(folder, { recursive: true, force: true });
	}
});

function folder() {
	let made = mkdtempSync(join(tmpdir(), "chopin-file-lock-"));
	folders.push(made);
	return made;
}

/** Every process started at "s<pid>". */
const probe = async (pid: number) => ({ id: `s${pid}`, at: 0 });

function running() {
	let child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"], { stdio: "ignore" });
	children.push(child);
	return child.pid!;
}

/** Where folder permissions can stand in for a file Windows holds: not on Windows, nor as root. */
const noPermissions = process.platform === "win32" || process.getuid?.() === 0;

test.skipIf(noPermissions)(
	"a lock Windows won't let go of at once is let go a moment later",
	async () => {
		let here = folder();
		await holdLock(join(here, "x.lock"), { probe }, async () => {
			// As while another chopin reads it.
			chmodSync(here, 0o500);
			setTimeout(() => chmodSync(here, 0o700), 150);
		});
		expect(readdirSync(here)).toEqual([]);
	},
);

test.skipIf(noPermissions)(
	"a lock that can't be read as it is taken over keeps the guards of those taking it over",
	async () => {
		let here = folder();
		let lock = join(here, "x.lock");
		// A chopin whose number another process has now, and one that died taking its lock over.
		let other = running();
		let left = JSON.stringify({ pid: other, processStart: "a start long gone", nonce: "n" });
		writeFileSync(lock, left);
		let guard = join(
			here,
			`x.lock.takeover-${createHash("sha256").update(left).digest("hex").slice(0, 16)}-1`,
		);
		writeFileSync(guard, JSON.stringify({ pid: spawnSync(process.execPath, ["-e", ""]).pid }));
		let asked = 0;
		let ran = holdLock(lock, {
			probe: async pid => {
				// Windows won't let the lock be read for a moment.
				if (pid === other && asked++ === 0) chmodSync(lock, 0o000);
				return probe(pid);
			},
		}, async () => "ran");
		await Bun.sleep(300);
		expect(existsSync(guard)).toBe(true);
		chmodSync(lock, 0o600);
		expect(await ran).toBe("ran");
		expect(readdirSync(here)).toEqual([]);
	},
);

test("a lock another caller of this process holds, or waits for, isn't tried", async () => {
	let here = folder();
	let lock = join(here, "x.lock");
	mkdirSync(here, { recursive: true });
	let tried: unknown;
	await holdLock(lock, { probe }, async () => {
		tried = await tryLock(lock, probe);
	});
	expect(tried).toBeUndefined();
	let release = await tryLock(lock, probe);
	expect(existsSync(lock)).toBe(true);
	await release!();
	expect(readdirSync(here)).toEqual([]);
});

test.skipIf(noPermissions)(
	"a lock whose name Windows refuses for a moment, as one just removed while another read it, is taken once it lets go",
	async () => {
		let here = folder();
		// Another chopin, reaching the folder by another name.
		let there = `${here}-there`;
		symlinkSync(here, there);
		folders.push(there);
		let letGo = Promise.withResolvers<void>();
		let holding = holdLock(join(there, "x.lock"), { probe }, () => letGo.promise);
		await Bun.sleep(50);
		let waiting = holdLock(join(here, "x.lock"), { probe }, async () => "ran");
		await Bun.sleep(100);
		letGo.resolve();
		await holding;
		// The holder let it go, and its name is refused to everyone a moment.
		chmodSync(here, 0o500);
		setTimeout(() => chmodSync(here, 0o700), 600);
		expect(await waiting).toBe("ran");
		expect(readdirSync(here)).toEqual([]);
	},
);

test("an earlier chopin's guard goes only once the chopin taking the lock over with it is gone", async () => {
	let here = folder();
	let lock = join(here, "x.lock");
	let guard = `${lock}.takeover`;
	writeFileSync(guard, JSON.stringify({ pid: running() }));
	await holdLock(lock, { probe }, () => clearLeftovers(lock, probe));
	expect(readdirSync(here)).toEqual(["x.lock.takeover"]);
	writeFileSync(guard, JSON.stringify({ pid: spawnSync(process.execPath, ["-e", ""]).pid }));
	await holdLock(lock, { probe }, () => clearLeftovers(lock, probe));
	expect(readdirSync(here)).toEqual([]);
});

test("a dead chopin's lock that a chopin from before is taking over is left to it", async () => {
	let here = folder();
	let lock = join(here, "x.lock");
	writeFileSync(lock, JSON.stringify({ pid: spawnSync(process.execPath, ["-e", ""]).pid }));
	// A chopin from before, taking the lock over under its one guard, a process of its own.
	let older = running();
	writeFileSync(`${lock}.takeover`, JSON.stringify({ pid: older, started: Date.now() }));
	expect(await tryLock(lock, probe)).toBeUndefined();
	let ran = false;
	let waiting = holdLock(lock, { probe }, async () => {
		ran = true;
	});
	await Bun.sleep(300);
	expect(ran).toBe(false);
	// It takes the lock, lets its guard go, and later the lock.
	writeFileSync(lock, JSON.stringify({ pid: older, started: Date.now() }));
	rmSync(`${lock}.takeover`);
	await Bun.sleep(300);
	expect(ran).toBe(false);
	rmSync(lock);
	await waiting;
	expect(ran).toBe(true);
	expect(readdirSync(here)).toEqual([]);
});

test("a chopin that took a dead chopin's lock over leaves none of its guards, the older one included", async () => {
	let here = folder();
	let lock = join(here, "x.lock");
	writeFileSync(lock, JSON.stringify({ pid: running(), processStart: "a start long gone" }));
	let inside: string[] = [];
	await holdLock(lock, { probe }, async () => {
		inside = readdirSync(here);
	});
	expect(inside).toEqual(["x.lock"]);
	expect(readdirSync(here)).toEqual([]);
});

test("what's left of a lock goes: guards of locks gone and the files of chopins gone, but not a waiting one's", async () => {
	let here = folder();
	let lock = join(here, "x.lock");
	// The guard of a lock that is gone, however live its taker.
	writeFileSync(
		join(here, "x.lock.takeover-0123456789abcdef-1"),
		JSON.stringify({ pid: running() }),
	);
	let dead = spawnSync(process.execPath, ["-e", ""]).pid;
	writeFileSync(join(here, `x.lock-${dead}-aaaa`), JSON.stringify({ pid: dead }));
	let waiting = `x.lock-${running()}-bbbb`;
	writeFileSync(
		join(here, waiting),
		JSON.stringify({ pid: Number.parseInt(waiting.split("-")[1]!) }),
	);
	await holdLock(lock, { probe }, () => clearLeftovers(lock, probe));
	expect(readdirSync(here)).toEqual([waiting]);
});
