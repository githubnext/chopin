import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentImage, VmSpec } from "./nvx";
import { diskCurrent, diskInUse, IMAGE_OWNED_PATHS, refreshDisk, refreshScript } from "./sandbox";
import { diskImage } from "./workspace";

let scratch = mkdtempSync(join(tmpdir(), "chopin-disk-refresh-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function image(uuid: string): AgentImage {
	return {
		layer: { path: "/images/agent.erofs", uuid },
		user: "1000:1000",
		path: [],
		environment: {},
	};
}

const OLD = "11111111-1111-1111-1111-111111111111";
const NEW = "22222222-2222-2222-2222-222222222222";

let tools = ["mkfs.ext4", "debugfs", "e2fsck"].every(tool =>
	spawnSync("sh", [
		"-c",
		`command -v ${tool} || test -x /usr/sbin/${tool} || test -x /sbin/${tool}`,
	])
		.status === 0
);
let path = `/usr/sbin:/sbin:${process.env.PATH ?? ""}`;

/** An ext4 disk made from the files `tree` names, with `opaque` folders marked as overlayfs does. */
function disk(tree: Record<string, string | null>, opaque: string[] = []) {
	let root = mkdtempSync(join(scratch, "root-"));
	for (let [name, content] of Object.entries(tree)) {
		let at = join(root, name);
		if (content === null) mkdirSync(at, { recursive: true });
		else {
			mkdirSync(join(at, ".."), { recursive: true });
			writeFileSync(at, content);
		}
	}
	let file = join(scratch, `${root.split("/").at(-1)}.ext4`);
	writeFileSync(file, "");
	spawnSync("truncate", ["-s", "64M", file]);
	let made = spawnSync("mkfs.ext4", ["-q", "-F", "-d", root, file], { env: { PATH: path } });
	expect(made.status).toBe(0);
	for (let folder of opaque) {
		let set = spawnSync(
			"debugfs",
			["-w", "-R", `ea_set ${folder} trusted.overlay.opaque y`, file],
			{ env: { PATH: path } },
		);
		expect(set.status).toBe(0);
	}
	return file;
}

function debugfs(file: string, request: string) {
	return spawnSync("debugfs", ["-R", request, file], { env: { PATH: path }, encoding: "utf8" });
}

function names(file: string, folder: string) {
	return debugfs(file, `ls -p ${folder}`).stdout.split("\n")
		.map(line => line.split("/")[5])
		.filter(name => name && name !== "." && name !== "..");
}

function refreshed(file: string) {
	return spawnSync("sh", ["-c", refreshScript(IMAGE_OWNED_PATHS, file)], {
		env: { PATH: path },
		encoding: "utf8",
	});
}

describe.skipIf(!tools || process.platform === "win32")(
	"clearing an image's paths from a disk",
	() => {
		test("a disk loses its copies of the image's paths, an opaque folder too, and keeps the rest", () => {
			let file = disk(
				{
					"upper/opt/chopin/agent/pdd-tools/verus": null,
					"upper/opt/chopin/agent/elan/toolchains/v4/lib/a.so": "library",
					"upper/opt/chopin/agent/with space/a file": "spaced",
					"upper/opt/chopin/bridge.mjs": "",
					"upper/work/repository/plan.md": "the Planner's own work",
					"upper/home/agent/.config/settings.json": "{}",
					"work": null,
				},
				["/upper/opt/chopin/agent/pdd-tools/verus"],
			);
			let result = refreshed(file);
			expect(result.status).toBe(0);
			expect(names(file, "/upper/opt/chopin")).toEqual(["bridge.mjs"]);
			expect(debugfs(file, "cat /upper/work/repository/plan.md").stdout).toBe(
				"the Planner's own work",
			);
			expect(debugfs(file, "cat /upper/home/agent/.config/settings.json").stdout).toBe("{}");
			// Nothing of it was saved anywhere else, and the file system is whole.
			expect(names(file, "/lost+found")).toEqual([]);
			let check = spawnSync("e2fsck", ["-fn", file], { env: { PATH: path } });
			expect(check.status).toBe(0);
		});

		test("a disk that has none of the image's paths is left as it was", () => {
			let file = disk({ "upper/work/repository/plan.md": "kept", "work": null });
			let result = refreshed(file);
			expect(result.status).toBe(0);
			expect(debugfs(file, "cat /upper/work/repository/plan.md").stdout).toBe("kept");
			expect(spawnSync("e2fsck", ["-fn", file], { env: { PATH: path } }).status).toBe(0);
		});
	},
);

describe("which image a disk was last booted on", () => {
	test("a fresh disk takes the image it first boots on, and only that one is current", () => {
		let file = join(scratch, "fresh.disk");
		writeFileSync(file, "");
		writeFileSync(diskImage(file), "fresh\n");
		expect(diskCurrent(file, image(OLD))).toBe(true);
		expect(readFileSync(diskImage(file), "utf8")).toBe(`${OLD}\n`);
		expect(diskCurrent(file, image(OLD))).toBe(true);
		expect(diskCurrent(file, image(NEW))).toBe(false);
	});

	test("a disk from before the record is never current", () => {
		let file = join(scratch, "earlier.disk");
		writeFileSync(file, "");
		expect(diskCurrent(file, image(NEW))).toBe(false);
	});
});

/** A state directory with a Planner's disk last booted on the old image. */
function planner() {
	let base = mkdtempSync(join(scratch, "state-"));
	let file = join(base, "planner.disk");
	writeFileSync(file, "disk", { mode: 0o600 });
	writeFileSync(diskImage(file), `${OLD}\n`);
	return { base, file };
}

describe.skipIf(process.platform === "win32")("readying a disk for a new image", () => {
	test("the guest mends a link to the disk alone, and the disk then records the new image", async () => {
		let { base, file } = planner();
		let seen: { spec: VmSpec; shared: string[]; same: boolean }[] = [];
		let result = await refreshDisk(file, image(NEW), base, async spec => {
			let host = spec.shares[0]!.host;
			seen.push({
				spec,
				shared: readdirSync(host),
				same: statSync(join(host, "disk.ext4")).ino === statSync(file).ino,
			});
			return { code: 0, output: "" };
		}, 4242);
		expect(result).toEqual({ ready: true });
		expect(seen).toHaveLength(1);
		expect(seen[0]!.shared).toEqual(["disk.ext4"]);
		expect(seen[0]!.same).toBe(true);
		expect(seen[0]!.spec.shares).toEqual([{ host: expect.any(String), guest: "/out", mode: "rw" }]);
		expect(seen[0]!.spec.disk).toBeUndefined();
		expect(seen[0]!.spec.command.at(-1)).toBe(refreshScript(IMAGE_OWNED_PATHS, "/out/disk.ext4"));
		expect(seen[0]!.spec.proxyPort).toBe(4242);
		expect(readFileSync(diskImage(file), "utf8")).toBe(`${NEW}\n`);
		// The link is gone, and the disk is its owner's alone again.
		expect(existsSync(seen[0]!.spec.shares[0]!.host)).toBe(false);
		expect(statSync(file).mode & 0o777).toBe(0o600);
		expect(readFileSync(file, "utf8")).toBe("disk");
	});

	test("a guest that fails leaves the old image recorded, so the next start tries again", async () => {
		let { base, file } = planner();
		let result = await refreshDisk(
			file,
			image(NEW),
			base,
			async () => ({ code: 8, output: "e2fsck: Bad magic number in super-block\n" }),
			1,
		);
		expect(result).toEqual({
			ready: false,
			why: "exit 8: e2fsck: Bad magic number in super-block",
		});
		expect(readFileSync(diskImage(file), "utf8")).toBe(`${OLD}\n`);
		expect(statSync(file).mode & 0o777).toBe(0o600);
	});

	test("a disk a running microVM still has is never touched", async () => {
		let { base, file } = planner();
		let launch = join(base, "nvx", "launches", "running");
		mkdirSync(launch, { recursive: true });
		writeFileSync(
			join(launch, "launch.json"),
			JSON.stringify({ pid: process.pid, owner: process.pid, disk: file }),
		);
		expect(diskInUse(base, file)).toBe(true);
		let ran = false;
		let result = await refreshDisk(file, image(NEW), base, async () => {
			ran = true;
			return { code: 0, output: "" };
		}, 1);
		expect(result).toEqual({ ready: false, why: "a microVM still has it" });
		expect(ran).toBe(false);
		expect(readFileSync(diskImage(file), "utf8")).toBe(`${OLD}\n`);
	});

	test("a launch record of a process that is gone doesn't hold the disk", () => {
		let { base, file } = planner();
		let launch = join(base, "nvx", "launches", "gone");
		mkdirSync(launch, { recursive: true });
		writeFileSync(
			join(launch, "launch.json"),
			JSON.stringify({ pid: 999_999_999, owner: 999_999_999, disk: file }),
		);
		expect(diskInUse(base, file)).toBe(false);
	});
});
