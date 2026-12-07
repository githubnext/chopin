import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	basePrefetcher,
	evictBases,
	noteBaseUse,
	PREFETCH_EVERY_MS,
	prefetchesOf,
	readingBaseCache,
} from "./base-prefetch";

const HOST = "poolaccount.blob.core.windows.net";
const SCOPE = "0123456789abcdef";

/** A base Chopin names, as `/api/connector/base-prefetch` answers it. */
function named(id: string, raw: string, repository = "R_repo", sas = `sas-${id}`) {
	return {
		id,
		contentId: `base-${raw.slice(0, 32)}`,
		rawSha256: raw,
		compactSha256: "c".repeat(64),
		url: `https://${HOST}/snapshots/${repository}/_bases/${id}`,
		host: HOST,
		credential: {
			type: "azure-sas" as const,
			sas,
			expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
		},
	};
}

/** A pool machine's snapshot folders, with a host engine whose `host ensure` fills the base cache. */
async function machine() {
	let root = await mkdtemp(join(tmpdir(), "base-prefetch-"));
	let tools = {
		engine: join(root, "engine"),
		helper: join(root, "helper.sock"),
		images: join(root, "images"),
		baseCache: join(root, "base"),
		staging: join(root, "staging"),
		slotsDirectory: join(root, "slots"),
		exportsDirectory: join(root, "exports"),
	};
	for (let folder of [tools.images, tools.baseCache, tools.staging]) await mkdir(folder);
	await writeFile(
		tools.engine,
		`#!/bin/sh
set -eu
dir=$(dirname "$0")
[ "$1" = snapshots ] && [ "$2" = host ] && [ "$3" = ensure ] || exit 2
raw=$(awk -v c="$4" '$1 == c { print $2 }' "$dir/bases")
printf '%s %s %s\\n' "$4" "$ATOMIC_SNAPSHOTS_BASE_STORAGE" "$(cat "$ATOMIC_SNAPSHOTS_BASE_CREDENTIAL_FILE")" >> "$dir/ensured"
if [ -e "$dir/slow" ]; then sleep 5; fi
mkdir -p "$ATOMIC_SNAPSHOTS_BASE_CACHE_DIR/${SCOPE}"
printf image > "$ATOMIC_SNAPSHOTS_BASE_CACHE_DIR/${SCOPE}/$raw.img"
printf '{}' > "$ATOMIC_SNAPSHOTS_BASE_CACHE_DIR/${SCOPE}/$raw.stamp.json"
printf '{"base":{"baseId":"%s","rawSha256":"%s","compactSha256":"${
			"c".repeat(64)
		}"}}\\n' "$4" "$raw"
`,
	);
	await chmod(tools.engine, 0o755);
	let bases = async (...list: ReturnType<typeof named>[]) =>
		await writeFile(
			join(root, "bases"),
			list.map(base => `${base.contentId} ${base.rawSha256}\n`).join(""),
		);
	let cached = async () =>
		(await readdir(join(tools.baseCache, SCOPE)).catch(() => [] as string[])).toSorted();
	let ensured = async () =>
		(await readFile(join(root, "ensured"), "utf8").catch(() => "")).trim().split("\n").filter(
			Boolean,
		);
	return { root, tools, bases, cached, ensured };
}

/** A Chopin whose prefetch route answers each machine's ask with `answer()`, and counts them. */
function chopin(answer: () => unknown) {
	let asked = 0;
	let server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: request => {
			if (new URL(request.url).pathname !== "/api/connector/base-prefetch") {
				return new Response(null, { status: 404 });
			}
			asked++;
			return Response.json(answer());
		},
	});
	return {
		url: server.url.origin,
		asked: () => asked,
		[Symbol.asyncDispose]: () => server.stop(true),
	};
}

test("Chopin's answer names at most three bases, each read with its own credential from its own prefix", () => {
	let one = named("base-one", "1".repeat(64));
	expect(prefetchesOf({ bases: [one] })).toEqual([{
		id: one.id,
		contentId: one.contentId,
		rawSha256: one.rawSha256,
		compactSha256: one.compactSha256,
		url: one.url,
		credential: one.credential,
	}]);
	expect(prefetchesOf({ bases: [] })).toEqual([]);
	let cases: Array<[string, unknown]> = [
		["four bases", { bases: ["1", "2", "3", "4"].map(n => named(`base-${n}`, n.repeat(64))) }],
		["a prefix of another base", {
			bases: [{ ...one, url: one.url.replace("base-one", "base-two") }],
		}],
		["a prefix outside bases", { bases: [{ ...one, url: one.url.replace("_bases", "docs") }] }],
		["a store off blob storage", {
			bases: [{ ...one, host: "evil.example.com", url: one.url.replace(HOST, "evil.example.com") }],
		}],
		["an ended credential", {
			bases: [{ ...one, credential: { ...one.credential, expiresAt: new Date(0).toISOString() } }],
		}],
		["no list", { bases: one }],
	];
	for (let [what, answer] of cases) expect(prefetchesOf(answer), what).toBeUndefined();
});

test.skipIf(process.platform === "win32")(
	"an idle machine keeps the bases Chopin names in its base cache, each fetched with its own credential, and asks again only after ten minutes",
	async () => {
		let { tools, bases, cached, ensured } = await machine();
		let one = named("base-one", "1".repeat(64));
		let two = named("base-two", "2".repeat(64), "R_other");
		await bases(one, two);
		await using server = chopin(() => ({ bases: [one, two] }));
		let clock = 0;
		let prefetch = basePrefetcher({
			url: server.url,
			machine: "machine-credential",
			tools,
			idle: () => true,
			now: () => clock,
		});
		let signal = new AbortController().signal;
		await prefetch(signal);
		expect(server.asked()).toBe(1);
		expect(await ensured()).toEqual([
			`${one.contentId} ${one.url} ${JSON.stringify(one.credential)}`,
			`${two.contentId} ${two.url} ${JSON.stringify(two.credential)}`,
		]);
		expect(await cached()).toEqual([
			`${one.rawSha256}.img`,
			`${one.rawSha256}.stamp.json`,
			`${two.rawSha256}.img`,
			`${two.rawSha256}.stamp.json`,
		]);
		// No credential is left behind on the machine.
		expect((await readdir(tools.staging)).filter(name => name.startsWith("prefetch-"))).toEqual([]);
		// Not again until ten minutes have passed.
		clock += PREFETCH_EVERY_MS - 1;
		await prefetch(signal);
		expect(server.asked()).toBe(1);
		clock += 1;
		await prefetch(signal);
		expect(server.asked()).toBe(2);
	},
);

test.skipIf(process.platform === "win32")(
	"a Planner, run or build that starts on the machine stops its prefetch, and nothing is removed from its cache then",
	async () => {
		let { root, tools, bases, cached } = await machine();
		let one = named("base-one", "1".repeat(64));
		await bases(one);
		await writeFile(join(root, "slow"), "");
		// A base from an earlier wake, past what the cache keeps, as far as eviction goes.
		await mkdir(join(tools.baseCache, SCOPE));
		await writeFile(join(tools.baseCache, SCOPE, `${"9".repeat(64)}.stamp.json`), "{}");
		await writeFile(join(tools.baseCache, SCOPE, `${"9".repeat(64)}.img`), "image");
		await using server = chopin(() => ({ bases: [one] }));
		let idle = true;
		let prefetch = basePrefetcher({
			url: server.url,
			machine: "machine-credential",
			tools,
			idle: () => idle,
		});
		setTimeout(() => idle = false, 300);
		let started = performance.now();
		await prefetch(new AbortController().signal);
		expect(performance.now() - started).toBeLessThan(4_000);
		expect(await cached()).toEqual([`${"9".repeat(64)}.img`, `${"9".repeat(64)}.stamp.json`]);
		// Not even asked while the machine runs something.
		let busy = basePrefetcher({
			url: server.url,
			machine: "machine-credential",
			tools,
			idle: () => false,
		});
		await busy(new AbortController().signal);
		expect(server.asked()).toBe(1);
	},
);

test("eviction keeps the bases Chopin named and then the most recently used, up to the limit, stamp and image together", async () => {
	let { tools, cached } = await machine();
	await mkdir(join(tools.baseCache, SCOPE));
	let raws = ["1", "2", "3", "4", "5"].map(n => n.repeat(64));
	for (let [index, raw] of raws.entries()) {
		await writeFile(join(tools.baseCache, SCOPE, `${raw}.stamp.json`), "{}");
		await writeFile(join(tools.baseCache, SCOPE, `${raw}.img`), "image");
		noteBaseUse(tools, raw, 1_000 + index);
	}
	// "1" was used least recently, but Chopin named it now; "2" and "3" are the oldest after it.
	expect(evictBases(tools, new Set([raws[0]!]), () => true, 3)).toBe(2);
	expect(await cached()).toEqual([
		`${raws[0]}.img`,
		`${raws[0]}.stamp.json`,
		`${raws[3]}.img`,
		`${raws[3]}.stamp.json`,
		`${raws[4]}.img`,
		`${raws[4]}.stamp.json`,
	]);
	// A base whose use was never noted, as from an earlier connector, goes before any that was.
	let unknown = "6".repeat(64);
	await writeFile(join(tools.baseCache, SCOPE, `${unknown}.stamp.json`), "{}");
	await writeFile(join(tools.baseCache, SCOPE, `${unknown}.img`), "image");
	expect(evictBases(tools, new Set(), () => true, 3)).toBe(1);
	expect(existsSync(join(tools.baseCache, SCOPE, `${unknown}.img`))).toBe(false);
});

test("nothing leaves the base cache while a wake or save reads it", async () => {
	let { tools, cached } = await machine();
	await mkdir(join(tools.baseCache, SCOPE));
	let raw = "7".repeat(64);
	await writeFile(join(tools.baseCache, SCOPE, `${raw}.stamp.json`), "{}");
	await writeFile(join(tools.baseCache, SCOPE, `${raw}.img`), "image");
	let done = Promise.withResolvers<void>();
	let reading = readingBaseCache(tools.baseCache, () => done.promise);
	expect(evictBases(tools, new Set(), () => true, 0)).toBe(0);
	expect(await cached()).toEqual([`${raw}.img`, `${raw}.stamp.json`]);
	done.resolve();
	await reading;
	expect(evictBases(tools, new Set(), () => true, 0)).toBe(1);
	expect(await cached()).toEqual([]);
});

test.skipIf(process.platform === "win32")(
	"a Chopin without the prefetch route, or one that refuses it, leaves the cache alone",
	async () => {
		let { tools, cached } = await machine();
		for (let answer of [{ error: "not-found" }, { bases: "none" }]) {
			await using server = chopin(() => answer);
			let prefetch = basePrefetcher({
				url: server.url,
				machine: "machine-credential",
				tools,
				idle: () => true,
			});
			await prefetch(new AbortController().signal);
			expect(server.asked()).toBe(1);
		}
		let gone = basePrefetcher({
			url: "http://127.0.0.1:1",
			machine: "machine-credential",
			tools,
			idle: () => true,
		});
		await gone(new AbortController().signal);
		expect(await cached()).toEqual([]);
	},
);
