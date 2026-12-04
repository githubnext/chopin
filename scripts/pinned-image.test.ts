import { afterAll, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = join(import.meta.dir, "pinned-image.sh");
const DIGEST = `sha256:${"a".repeat(64)}`;
/** Another image's ID, as a cache entry under the right key could hold. */
const OTHER = `sha256:${"b".repeat(64)}`;
/** The ID the classic image store gives it: its config digest. */
const CONFIG = `sha256:${"c".repeat(64)}`;
const IMAGE = `postgres:17-alpine@${DIGEST}`;
const IDS = `${DIGEST} ${CONFIG}`;
const MIRROR = `mirror.gcr.io/library/postgres@${DIGEST}`;
const HUB = `docker.io/library/postgres@${DIGEST}`;

let scratch = mkdtempSync(join(tmpdir(), "pinned-image-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/**
 * A docker that keeps each image's ID in a file: `load` reads an archive's `name id` line, `save`
 * writes one, and `pull` gives a source the ID its digest names unless `refusing` names its
 * registry, which answers as a rate-limited one does. Every call is logged.
 */
function docker(refusing: string[] = []) {
	let folder = mkdtempSync(join(scratch, "docker-"));
	let store = join(folder, "store");
	mkdirSync(store);
	let log = join(folder, "calls.log");
	let program = join(folder, "docker");
	writeFileSync(
		program,
		`#!/usr/bin/env bash
set -eu
echo "$*" >> '${log}'
key() { printf '%s' "$1" | tr '/:@' '___'; }
case "$1" in
	pull)
		for refused in ${refusing.join(" ")}; do
			[ "\${3%%/*}" = "$refused" ] && { echo "toomanyrequests: 429 Too Many Requests" >&2; exit 1; }
		done
		echo "\${3##*@}" > '${store}'/"$(key "$3")"
		echo "$3" ;;
	tag) cp '${store}'/"$(key "$2")" '${store}'/"$(key "$3")" ;;
	image) cat '${store}'/"$(key "$5")" 2>/dev/null || exit 1 ;;
	load) read -r name id < "$4"; echo "$id" > '${store}'/"$(key "$name")"; echo "Loaded image: $name" ;;
	save) echo "$4 $(cat '${store}'/"$(key "$4")")" > "$3" ;;
	rmi) rm -f '${store}'/"$(key "$3")" ;;
	*) exit 3 ;;
esac
`,
	);
	chmodSync(program, 0o755);
	return {
		program,
		calls: () => readFileSync(log, "utf8").split("\n").filter(Boolean),
		/** The ID it gives `name` now. */
		id: (name: string) => {
			let file = join(store, name.replaceAll(/[/:@]/g, "_"));
			return existsSync(file) ? readFileSync(file, "utf8").trim() : undefined;
		},
	};
}

function run(mode: string, archive: string, fake: ReturnType<typeof docker>, waits = "0 0 0") {
	let ran = Bun.spawnSync(["bash", SCRIPT, mode, IMAGE, IDS, archive], {
		env: { ...process.env, DOCKER: fake.program, PINNED_IMAGE_WAITS: waits },
	});
	return { code: ran.exitCode, out: ran.stdout.toString(), err: ran.stderr.toString() };
}

function archiveOf(id: string) {
	let archive = join(mkdtempSync(join(scratch, "cache-")), "image.tar");
	writeFileSync(archive, `postgres:17-alpine ${id}\n`);
	return archive;
}

test("a saved archive of the pinned image is loaded, checked by its ID, and nothing is pulled", () => {
	for (let id of [DIGEST, CONFIG]) {
		let fake = docker();
		let ran = run("load", archiveOf(id), fake);
		expect(ran.code).toBe(0);
		expect(fake.calls().filter(call => call.startsWith("pull"))).toEqual([]);
		expect(fake.id("postgres:17-alpine")).toBe(id);
	}
});

test("an archive that loads as another image is discarded, and the image pulled by its digest and checked", () => {
	let fake = docker();
	let archive = archiveOf(OTHER);
	let ran = run("load", archive, fake);
	expect(ran.code).toBe(0);
	expect(ran.err).toContain(`loaded as ${OTHER}, not the pinned image: discarding it`);
	expect(existsSync(archive)).toBe(false);
	expect(fake.calls().filter(call => !call.startsWith("image inspect"))).toEqual([
		"rmi --force postgres:17-alpine",
		`load --quiet --input ${archive}`,
		"rmi --force postgres:17-alpine",
		`pull --quiet ${MIRROR}`,
		`tag ${MIRROR} postgres:17-alpine`,
	]);
	expect(fake.id("postgres:17-alpine")).toBe(DIGEST);
});

test("with no saved archive, as when its cache entry was evicted, the image is pulled by its digest", () => {
	let fake = docker();
	let ran = run("load", join(scratch, "evicted", "image.tar"), fake);
	expect(ran.code).toBe(0);
	expect(ran.err).toContain("No saved archive of");
	expect(fake.calls().filter(call => call.startsWith("pull"))).toEqual([`pull --quiet ${MIRROR}`]);
	expect(fake.id("postgres:17-alpine")).toBe(DIGEST);
});

test("a mirror that answers 429 fails over to Docker Hub in the same round, not after a wait", () => {
	let fake = docker(["mirror.gcr.io"]);
	// A second round would come only after a minute, which this test doesn't wait for.
	let ran = run("load", join(scratch, "evicted", "image.tar"), fake, "0 60");
	expect(ran.code).toBe(0);
	expect(fake.calls().filter(call => call.startsWith("pull"))).toEqual([
		`pull --quiet ${MIRROR}`,
		`pull --quiet ${HUB}`,
	]);
	expect(fake.id("postgres:17-alpine")).toBe(DIGEST);
});

test("an image neither registry will give fails the job after its rounds, saying so", () => {
	let fake = docker(["mirror.gcr.io", "docker.io"]);
	let ran = run("load", join(scratch, "evicted", "image.tar"), fake);
	expect(ran.code).toBe(1);
	expect(ran.err).toContain(
		`Couldn't pull ${IMAGE} from Google's mirror of Docker Hub or from Docker Hub.`,
	);
	expect(fake.calls().filter(call => call.startsWith("pull"))).toHaveLength(6);
});

test("pull saves the pinned image, checked, to the archive the run's jobs restore", () => {
	let fake = docker();
	let archive = join(mkdtempSync(join(scratch, "save-")), "images", "image.tar");
	let ran = run("pull", archive, fake);
	expect(ran.code).toBe(0);
	expect(readFileSync(archive, "utf8").trim()).toBe(`postgres:17-alpine ${DIGEST}`);
});

test("an image not pinned by its digest is refused before anything runs", () => {
	let fake = docker();
	let ran = Bun.spawnSync(["bash", SCRIPT, "load", "postgres:17-alpine", IDS, "x"], {
		env: { ...process.env, DOCKER: fake.program },
	});
	expect(ran.exitCode).toBe(2);
	expect(ran.stderr.toString()).toContain("isn't pinned by its digest");
});
