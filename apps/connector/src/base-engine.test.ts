import { expect, test } from "bun:test";
import {
	chmodSync,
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
import { dirname, join } from "node:path";
import type { BaseBuildReport } from "./base-build";
import { HOST_FACTS, type PathFacts } from "./snapshot-engine";
import type { SnapshotKey } from "./snapshot-grant";
import {
	baseEngine,
	engineCheckpoint,
	type HostTools,
	reportBase,
	type StoreGrant,
} from "./base-engine";

const COMMIT = "7fd1a60b01f91b314f59955a4e4d4e80d8edf11d";
const SHA = "a".repeat(64);
const BASE = "66666666-7777-4888-8999-aaaaaaaaaaaa";
const CONTENT = `base-${"b".repeat(32)}`;

/** A folder for one test, removed after it. */
function folder(name: string) {
	let path = mkdtempSync(join(tmpdir(), `chopin-${name}-`));
	return { path, [Symbol.dispose]: () => rmSync(path, { recursive: true, force: true }) };
}

/**
 * Atomic's engine as a script: it writes what it was run with to `ran`, and prints `reply`, exiting
 * with `code`. The engine reaches neither: both are named in the script itself, as runHostSnapshots
 * hands the engine an environment of its own.
 */
function engine(dir: string, reply: string, code = 0) {
	let path = join(dir, "atomic");
	writeFileSync(join(dir, "reply"), reply);
	writeFileSync(
		path,
		[
			"#!/bin/sh",
			`{ pwd; printf '%s\\n' "$@"; printf 'cache=%s\\n' "$ATOMIC_SNAPSHOTS_BASE_CACHE_DIR"; } > '${
				join(dir, "ran")
			}'`,
			`cat '${join(dir, "reply")}'`,
			`exit ${code}`,
			"",
		].join("\n"),
	);
	chmodSync(path, 0o755);
	return path;
}

const host = (engine: string): HostTools =>
	({
		engine,
		helper: "/run/pool/helper.sock",
		images: "/srv/images",
		staging: "/srv/staging",
	}) as HostTools;

test.skipIf(process.platform === "win32")(
	"the engine runs one host command through the helper in the build's private folder, its base cache there, and answers its JSON",
	async () => {
		using dir = folder("base-engine");
		using scratch = folder("base-scratch");
		let run = baseEngine(host(engine(dir.path, '{"handle":"h-1"}\n')), () => scratch.path);

		expect(await run(["checkpoint", "--image", "/srv/images/b.img"], new AbortController().signal))
			.toEqual({ handle: "h-1" });

		expect(readFileSync(join(dir.path, "ran"), "utf8").split("\n")).toEqual([
			scratch.path,
			"snapshots",
			"host",
			"checkpoint",
			"--image",
			"/srv/images/b.img",
			"--mount-helper",
			"/run/pool/helper.sock",
			"--json",
			`cache=${join(scratch.path, "cache")}`,
			"",
		]);
	},
);

test.skipIf(process.platform === "win32")(
	"the engine refuses without the build's private folder, and names a refused base's credential apart from any other failure",
	async () => {
		using dir = folder("base-engine");
		using scratch = folder("base-scratch");
		let signal = new AbortController().signal;

		await expect(baseEngine(host(engine(dir.path, "{}\n")), () => undefined)(["release"], signal))
			.rejects.toThrow("The base build's private folder isn't available.");
		expect(existsSync(join(dir.path, "ran"))).toBe(false);

		let other =
			"Atomic couldn't prepare the repository base. Check the pool image's snapshot tools and storage.";
		for (
			let [reply, code] of [
				['{"error":{"code":"chain-conflict"}}\n', 1],
				["not json\n", 0],
				['{"ok":true}\n', 3],
			] as const
		) {
			await expect(
				baseEngine(host(engine(dir.path, reply, code)), () => scratch.path)(["publish"], signal),
			)
				.rejects.toThrow(other);
		}
		await expect(
			baseEngine(
				host(engine(dir.path, '{"error":{"code":"secret-in-diff"}}\n', 1)),
				() => scratch.path,
			)([
				"publish",
			], signal),
		).rejects.toThrow(
			"The repository base held a credential its build used, so it wasn't published.",
		);
	},
);

/** A checkpoint through a stand-in engine that records each call and answers as `answers` says. */
async function checkpointed(
	scratch: string | undefined,
	options: {
		checkpoint?: Record<string, unknown>;
		base?: Record<string, unknown>;
		publish?: (args: string[], signal: AbortSignal) => Promise<Record<string, unknown>>;
		deadline?: number;
		secrets?: readonly string[];
		host?: HostTools;
		key?: SnapshotKey;
		facts?: PathFacts;
	} = {},
) {
	let calls: string[][] = [];
	let checkpoint = await engineCheckpoint({
		host: options.host ?? host("/opt/atomic"),
		imagePath: "/srv/images/b.img",
		job: {
			repository: "octocat/Hello-World",
			commit: COMMIT,
			...(options.key ? { encryption: { base: options.key } } : {}),
		},
		...(options.facts ? { facts: options.facts } : {}),
		scratch: () => scratch,
		renew: async (): Promise<StoreGrant> => ({
			url: "https://acct.blob.core.windows.net/c/r/_bases/b",
			credential: { type: "azure-sas", sas: "sv=1", expiresAt: "2026-12-06T13:00:00.000Z" },
			deadline: options.deadline ?? performance.now() + 60_000,
		}),
		runEngine: async (args, signal) => {
			calls.push(args);
			if (args[0] === "checkpoint") {
				return options.checkpoint ?? { handle: "h/1", attestation: { sig: "s" }, position: 2 };
			}
			if (args[0] === "publish" && options.publish) return options.publish(args, signal);
			return {
				base: options.base ?? { baseId: CONTENT, rawSha256: SHA, compactSha256: SHA },
			};
		},
		...(options.secrets ? { secrets: options.secrets } : {}),
	}, new AbortController().signal);
	return { checkpoint, calls };
}

test("a checkpoint names the image to the helper, publishes it as the commit of its repository, and releases it by the helper's handle", async () => {
	using scratch = folder("base-scratch");
	let stored: { credential: unknown; mode: number } | undefined;
	let { checkpoint, calls } = await checkpointed(scratch.path, {
		publish: async args => {
			let file = args[args.indexOf("--credential-file") + 1]!;
			stored = {
				credential: JSON.parse(readFileSync(file, "utf8")),
				mode: statSync(file).mode & 0o777,
			};
			return { base: { baseId: CONTENT, rawSha256: SHA, compactSha256: "c".repeat(64) } };
		},
	});
	expect(checkpoint.position).toBe(2);
	expect(checkpoint.attestation).toEqual({ sig: "s" });

	expect(await checkpoint.upload(new AbortController().signal)).toEqual({
		contentId: CONTENT,
		rawSha256: SHA,
		compactSha256: "c".repeat(64),
	});
	await checkpoint.release();

	expect(calls).toEqual([
		["checkpoint", "--mount-helper-image-dir", "/srv/images", "--image", "/srv/images/b.img"],
		[
			"publish",
			"--handle",
			'"h/1"',
			"--storage",
			"https://acct.blob.core.windows.net/c/r/_bases/b",
			"--credential-file",
			join(scratch.path, "store.json"),
			"--repo-url",
			"https://github.com/octocat/Hello-World.git",
			"--head",
			COMMIT,
		],
		["release", "--handle", '"h/1"'],
	]);
	expect(stored).toEqual({
		credential: { type: "azure-sas", sas: "sv=1", expiresAt: "2026-12-06T13:00:00.000Z" },
		mode: 0o600,
	});
	expect(readdirSync(scratch.path)).toEqual([]);
});

/** This machine as it is, but kept as a pool machine that takes Chopin's keys is: no swap, no core dumps. */
const KEEPS_KEYS: PathFacts = {
	...HOST_FACTS,
	swaps: () => "Filename\t\t\t\tType\t\tSize\t\tUsed\t\tPriority\n",
	corePattern: () => "core\n",
	limits: () => "Max core file size        0                    0                    bytes\n",
};
const BASE_KEY: SnapshotKey = { version: 1, key: new Uint8Array(32).map((_, i) => 100 + i) };

/** A pool machine's snapshot tools whose engine reads key files, with a private folder in memory for them. */
function keyedHost(
	dir: string,
	keys: string | undefined,
	help = "--encryption-key-file --base-encryption-key-file\n",
) {
	return { ...host(engine(dir, help)), ...(keys ? { keys } : {}) } as HostTools;
}

test.skipIf(process.platform !== "linux")(
	"with snapshot encryption on, a publish seals the base under the repository's base key, read from a private file in memory of its own, gone after",
	async () => {
		using dir = folder("base-engine");
		using scratch = folder("base-scratch");
		let keys = mkdtempSync("/dev/shm/base-engine-keys-");
		try {
			let seen: { key: string; mode: number; folder: number; inKeys: boolean } | undefined;
			let { checkpoint, calls } = await checkpointed(scratch.path, {
				host: keyedHost(dir.path, keys),
				key: BASE_KEY,
				facts: KEEPS_KEYS,
				publish: async args => {
					let file = args[args.indexOf("--encryption-key-file") + 1]!;
					seen = {
						key: readFileSync(file).toString("hex"),
						mode: statSync(file).mode & 0o777,
						folder: statSync(dirname(file)).mode & 0o777,
						inKeys: dirname(dirname(file)) === keys,
					};
					return { base: { baseId: CONTENT, rawSha256: SHA, compactSha256: SHA } };
				},
			});
			await checkpoint.upload(new AbortController().signal);
			expect(seen).toEqual({
				key: Buffer.from(BASE_KEY.key).toString("hex"),
				mode: 0o600,
				folder: 0o700,
				inKeys: true,
			});
			// The publish's store, and the key it seals the base under: never the key itself.
			let publish = calls[1]!;
			expect(publish.slice(publish.indexOf("--storage"), publish.indexOf("--storage") + 2)).toEqual(
				[
					"--storage",
					"https://acct.blob.core.windows.net/c/r/_bases/b",
				],
			);
			expect(publish).toContain("--encryption-key-file");
			for (
				let form of [
					Buffer.from(BASE_KEY.key).toString("hex"),
					Buffer.from(BASE_KEY.key).toString("base64url"),
					Buffer.from(BASE_KEY.key).toString("base64"),
				]
			) {
				expect(publish.join(" ")).not.toContain(form);
			}
			expect(readdirSync(keys)).toEqual([]);
			expect(readdirSync(scratch.path)).toEqual([]);
		} finally {
			rmSync(keys, { recursive: true, force: true });
		}
	},
);

test.skipIf(process.platform !== "linux")(
	"a machine that can't keep the base key in memory alone publishes nothing, never a base unsealed",
	async () => {
		using dir = folder("base-engine");
		using scratch = folder("base-scratch");
		let keys = mkdtempSync("/dev/shm/base-engine-keys-");
		try {
			let said =
				"This pool machine can't keep Chopin's encryption keys in memory alone, so it didn't publish the repository's base. Turn swap off and send core dumps to a file in the pool image, and run the connector as its user's systemd service.";
			mkdirSync(join(dir.path, "old"));
			for (
				let [what, machine, facts] of [
					[
						"swap on",
						keyedHost(dir.path, keys),
						{
							...KEEPS_KEYS,
							swaps: () => `${KEEPS_KEYS.swaps()}/swapfile\tfile\t4194300\t0\t-2\n`,
						},
					],
					[
						"core dumps to a program",
						keyedHost(dir.path, keys),
						{ ...KEEPS_KEYS, corePattern: () => "|/usr/share/apport/apport -p%p -- %E\n" },
					],
					["no private folder in memory", keyedHost(dir.path, undefined), KEEPS_KEYS],
					// Private and the connector's own, but on ext4, whatever this host's temporary folder is on.
					[
						"a folder on a disk",
						keyedHost(dir.path, scratch.path),
						{
							...KEEPS_KEYS,
							statfs: (path: string) =>
								path === scratch.path ? { type: 0xef53 } : HOST_FACTS.statfs(path),
						},
					],
					[
						"an engine that can't read key files",
						keyedHost(join(dir.path, "old"), keys, "--storage\n"),
						KEEPS_KEYS,
					],
				] as const
			) {
				let { checkpoint, calls } = await checkpointed(scratch.path, {
					host: machine,
					key: BASE_KEY,
					facts,
				});
				await expect(checkpoint.upload(new AbortController().signal), what).rejects.toThrow(said);
				expect(calls.map(args => args[0]), what).toEqual(["checkpoint"]);
				expect(readdirSync(keys), what).toEqual([]);
				expect(readdirSync(scratch.path), what).toEqual([]);
			}
		} finally {
			rmSync(keys, { recursive: true, force: true });
		}
	},
);

test("a checkpoint the helper answers without a handle, an attestation or a position is refused", async () => {
	using scratch = folder("base-scratch");
	await expect(checkpointed(scratch.path, { checkpoint: { handle: "h-1", position: 1 } })).rejects
		.toThrow(
			"The image helper returned an invalid base checkpoint.",
		);
});

test("an upload without the build's private folder, or with Chopin's credential run out, publishes nothing", async () => {
	using scratch = folder("base-scratch");
	let missing = await checkpointed(undefined);
	await expect(missing.checkpoint.upload(new AbortController().signal)).rejects.toThrow(
		"The base build's private folder isn't available.",
	);
	let expired = await checkpointed(scratch.path, { deadline: performance.now() - 1 });
	await expect(expired.checkpoint.upload(new AbortController().signal)).rejects.toThrow(
		"Chopin's upload credential expired.",
	);
	for (let { calls } of [missing, expired]) {
		expect(calls.map(args => args[0])).toEqual(["checkpoint"]);
	}
	expect(readdirSync(scratch.path)).toEqual([]);
});

test("a publish stops when Chopin's credential runs out while it runs, and leaves no credential behind", async () => {
	using scratch = folder("base-scratch");
	let { checkpoint } = await checkpointed(scratch.path, {
		deadline: performance.now() + 200,
		publish: (_args, signal) =>
			new Promise((_resolve, reject) => {
				signal.addEventListener("abort", () => reject(signal.reason), { once: true });
			}),
	});
	await expect(checkpoint.upload(new AbortController().signal)).rejects.toThrow();
	expect(readdirSync(scratch.path)).toEqual([]);
});

test("a publish with values to scan reads them from a private file; without any, it lists no file", async () => {
	using scratch = folder("base-scratch");
	let seen: { values: unknown; mode: number } | undefined;
	let scanned = await checkpointed(scratch.path, {
		secrets: ["ghs_guestBaseCloneToken0123456789"],
		publish: async args => {
			let scan = args[args.indexOf("--scan-secrets-file") + 1]!;
			seen = {
				values: JSON.parse(readFileSync(scan, "utf8")).values,
				mode: statSync(scan).mode & 0o777,
			};
			return { base: { baseId: CONTENT, rawSha256: SHA, compactSha256: SHA } };
		},
	});
	await scanned.checkpoint.upload(new AbortController().signal);
	expect(scanned.calls[1]!.slice(-2)).toEqual([
		"--scan-secrets-file",
		join(scratch.path, "scan.json"),
	]);
	expect(seen).toEqual({ values: ["ghs_guestBaseCloneToken0123456789"], mode: 0o600 });

	let scanFile: boolean | undefined;
	let plain = await checkpointed(scratch.path, {
		secrets: [],
		publish: async () => {
			scanFile = existsSync(join(scratch.path, "scan.json"));
			return { base: { baseId: CONTENT, rawSha256: SHA, compactSha256: SHA } };
		},
	});
	await plain.checkpoint.upload(new AbortController().signal);
	expect(plain.calls[1]).not.toContain("--scan-secrets-file");
	expect(scanFile, "no scan file is written without values to scan").toBe(false);
	expect(readdirSync(scratch.path)).toEqual([]);
});

test("a publish whose engine has already removed its credential file still answers the base", async () => {
	using scratch = folder("base-scratch");
	let { checkpoint } = await checkpointed(scratch.path, {
		publish: async args => {
			rmSync(args[args.indexOf("--credential-file") + 1]!);
			return { base: { baseId: CONTENT, rawSha256: SHA, compactSha256: SHA } };
		},
	});
	expect(await checkpoint.upload(new AbortController().signal)).toEqual({
		contentId: CONTENT,
		rawSha256: SHA,
		compactSha256: SHA,
	});
	expect(readdirSync(scratch.path)).toEqual([]);
});

test("a publish never writes over a credential or scan file already in the build's folder", async () => {
	using scratch = folder("base-scratch");
	for (let name of ["store.json", "scan.json"]) {
		writeFileSync(join(scratch.path, name), "kept");
		let { checkpoint, calls } = await checkpointed(scratch.path, {
			secrets: ["ghs_guestBaseCloneToken0123456789"],
		});
		await expect(checkpoint.upload(new AbortController().signal)).rejects.toThrow(/EEXIST/);
		expect(calls.map(args => args[0]), name).toEqual(["checkpoint"]);
		rmSync(join(scratch.path, name), { force: true });
	}
});

test("a publish whose base lacks its id or either digest fails, and removes its files all the same", async () => {
	using scratch = folder("base-scratch");
	let whole = { baseId: CONTENT, rawSha256: SHA, compactSha256: SHA };
	for (let missing of ["baseId", "rawSha256", "compactSha256"] as const) {
		let base: Record<string, unknown> = { ...whole };
		delete base[missing];
		let { checkpoint } = await checkpointed(scratch.path, {
			base,
			secrets: ["ghs_guestBaseCloneToken0123456789"],
		});
		await expect(checkpoint.upload(new AbortController().signal), missing).rejects.toThrow(
			"Atomic returned incomplete base information.",
		);
		expect(readdirSync(scratch.path), missing).toEqual([]);
	}
	let { checkpoint } = await checkpointed(scratch.path, {
		publish: async () => ({}),
	});
	await expect(checkpoint.upload(new AbortController().signal)).rejects.toThrow(
		"Atomic returned incomplete base information.",
	);
});

/** Chopin's base-build/result, answering each post with the next of `answers`, recording what it got. */
function chopin(answers: Array<() => Response>) {
	let posts: unknown[] = [];
	let server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			if (new URL(request.url).pathname !== "/api/connector/base-build/result") {
				return new Response(null, { status: 404 });
			}
			posts.push(await request.json());
			return (answers.shift() ?? (() => new Response(null, { status: 503 })))();
		},
	});
	return { url: server.url.origin, posts, [Symbol.asyncDispose]: () => server.stop(true) };
}

const PUBLISHED: BaseBuildReport = {
	lease: "11111111-2222-4333-8444-555555555555",
	attestation: { sig: "s" },
	setup: { ok: true },
	contentId: CONTENT,
	rawSha256: SHA,
	compactSha256: "c".repeat(64),
};
const confirmed = (base: Record<string, unknown>) => () =>
	Response.json({
		base: {
			id: BASE,
			contentId: CONTENT,
			rawSha256: SHA,
			compactSha256: "c".repeat(64),
			kind: "blueprint",
			...base,
		},
	});

test("a report of a published base counts only when Chopin answers with that very base, of the kind its setup made", async () => {
	let signal = new AbortController().signal;
	{
		await using server = chopin([confirmed({})]);
		await reportBase(server.url, "machine", BASE, PUBLISHED, signal);
		expect(server.posts).toEqual([PUBLISHED]);
	}
	{
		await using server = chopin([confirmed({ kind: "clone-only" })]);
		await reportBase(server.url, "machine", BASE, {
			...PUBLISHED,
			setup: { ok: false, step: 2, exitCode: 1 },
		}, signal);
	}
	for (
		let wrong of [
			{ id: "77777777-7777-4888-8999-aaaaaaaaaaaa" },
			{ contentId: `base-${"d".repeat(32)}` },
			{ rawSha256: "d".repeat(64) },
			{ compactSha256: "d".repeat(64) },
			{ kind: "clone-only" },
		]
	) {
		await using server = chopin([confirmed(wrong), () => new Response(null, { status: 204 })]);
		await expect(reportBase(server.url, "machine", BASE, PUBLISHED, signal), JSON.stringify(wrong))
			.rejects.toThrow(
				"Chopin didn't confirm the base build result.",
			);
		// Not taken: let go of as a failed build, so its lease is closed.
		expect(server.posts).toEqual([PUBLISHED, { lease: PUBLISHED.lease, failed: true }]);
	}
	{
		await using server = chopin([
			() => new Response(null, { status: 204 }),
			() => new Response(null, { status: 204 }),
		]);
		await expect(reportBase(server.url, "machine", BASE, PUBLISHED, signal)).rejects.toThrow(
			"Chopin didn't confirm the base build result.",
		);
	}
});

test("a report of a failed build counts when Chopin takes it with nothing to say, and not when it answers otherwise", async () => {
	let signal = new AbortController().signal;
	let failed: BaseBuildReport = { lease: PUBLISHED.lease, failed: true };
	{
		await using server = chopin([() => new Response(null, { status: 204 })]);
		await reportBase(server.url, "machine", BASE, failed, signal);
		expect(server.posts).toEqual([failed]);
	}
	{
		await using server = chopin([confirmed({})]);
		await expect(reportBase(server.url, "machine", BASE, failed, signal)).rejects.toThrow(
			"Chopin didn't confirm the base build result.",
		);
	}
});

test("a too-large failure report an older server refuses as invalid-request is resent once without reason", async () => {
	let signal = new AbortController().signal;
	let tooLarge: BaseBuildReport = { lease: PUBLISHED.lease, failed: true, reason: "too-large" };
	let plain: BaseBuildReport = { lease: PUBLISHED.lease, failed: true };
	let invalid = () =>
		Response.json(
			{ error: "invalid-request", message: "The request has a field this route doesn't take." },
			{ status: 400 },
		);
	{
		await using server = chopin([invalid, () => new Response(null, { status: 204 })]);
		let started = performance.now();
		await reportBase(server.url, "machine", BASE, tooLarge, signal);
		expect(server.posts).toEqual([tooLarge, plain]);
		expect(performance.now() - started).toBeLessThan(900);
	}
	{
		await using server = chopin([
			invalid,
			() => new Response(null, { status: 503 }),
			() => new Response(null, { status: 204 }),
		]);
		await reportBase(server.url, "machine", BASE, tooLarge, signal);
		expect(server.posts).toEqual([tooLarge, plain, plain]);
	}
	{
		await using server = chopin([invalid, invalid]);
		await expect(reportBase(server.url, "machine", BASE, tooLarge, signal)).rejects.toThrow();
		expect(server.posts).toEqual([tooLarge, plain]);
	}
	for (
		let [label, report, reply] of [
			["400 without invalid-request", tooLarge, () => new Response("bad request", { status: 400 })],
			[
				"400 with another error code",
				tooLarge,
				() => Response.json({ error: "bad-header" }, { status: 400 }),
			],
			[
				"403 refusal",
				tooLarge,
				() => Response.json({ error: "attestation-invalid" }, { status: 403 }),
			],
			["409 run-unknown", tooLarge, () => Response.json({ error: "run-unknown" }, { status: 409 })],
			["plain failure", plain, invalid],
		] as const
	) {
		await using server = chopin([reply, () => new Response(null, { status: 204 })]);
		await expect(reportBase(server.url, "machine", BASE, report, signal), label).rejects.toThrow();
		expect(server.posts, label).toEqual([report]);
	}
	{
		let stop = new AbortController();
		let posts: unknown[] = [];
		let server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				posts.push(await request.json());
				stop.abort();
				return invalid();
			},
		});
		try {
			await expect(reportBase(server.url.origin, "machine", BASE, tooLarge, stop.signal)).rejects
				.toThrow();
			expect(posts).toEqual([tooLarge]);
		} finally {
			server.stop(true);
		}
	}
});

test(
	"a report of a setup that couldn't be used, which an older server refuses as invalid-request, is sent again once as a plain failure, so its lease is closed",
	async () => {
		let signal = new AbortController().signal;
		let unusable: BaseBuildReport = {
			...PUBLISHED,
			setup: { ok: false, unusable: "invalid" },
		};
		let plain: BaseBuildReport = { lease: PUBLISHED.lease, failed: true };
		let invalid = () =>
			Response.json(
				{ error: "invalid-request", message: "The request has a field this route doesn't take." },
				{ status: 400 },
			);
		{
			await using server = chopin([invalid, () => new Response(null, { status: 204 })]);
			await reportBase(server.url, "machine", BASE, unusable, signal);
			expect(server.posts).toEqual([unusable, plain]);
		}
		// Any other refusal is no older server's answer to what it can't read: the report wasn't taken,
		// and is let go of as a failed build all the same, so its lease is closed.
		for (
			let [label, report, reply] of [
				["a failed step", { ...PUBLISHED, setup: { ok: false, step: 2, exitCode: 1 } }, invalid],
				["a setup that timed out", { ...PUBLISHED, setup: { ok: false, timedOut: true } }, invalid],
				[
					"409 run-unknown",
					unusable,
					() => Response.json({ error: "run-unknown" }, { status: 409 }),
				],
			] as const
		) {
			await using server = chopin([reply, () => new Response(null, { status: 204 })]);
			await expect(reportBase(server.url, "machine", BASE, report, signal), label).rejects
				.toThrow();
			expect(server.posts, label).toEqual([report, plain]);
		}
		// No answer at all says nothing of what the server read: the report is tried again as it was.
		{
			await using server = chopin([
				() => new Response(null, { status: 503 }),
				confirmed({ kind: "clone-only" }),
			]);
			await reportBase(server.url, "machine", BASE, unusable, signal);
			expect(server.posts).toEqual([unusable, unusable]);
		}
	},
	20_000,
);

test(
	"a base Chopin refuses is let go of as a failed build, once, by its lease, so its lease is closed; one it took, or a stopped build, sends nothing more",
	async () => {
		let signal = new AbortController().signal;
		let failed: BaseBuildReport = { lease: PUBLISHED.lease, failed: true };
		let taken = () => new Response(null, { status: 204 });
		for (
			let [label, refusal] of [
				[
					"a base that isn't the one reported",
					() => Response.json({ error: "attestation-invalid" }, { status: 403 }),
				],
				[
					"a base whose files aren't there",
					() => Response.json({ error: "base-missing" }, { status: 409 }),
				],
			] as const
		) {
			await using server = chopin([refusal, taken]);
			await expect(reportBase(server.url, "machine", BASE, PUBLISHED, signal), label).rejects
				.toThrow();
			expect(server.posts, label).toEqual([PUBLISHED, failed]);
		}
		// A failure Chopin doesn't take, as one for a lease a base was recorded under, changes nothing more.
		{
			await using server = chopin([
				() => Response.json({ error: "attestation-invalid" }, { status: 403 }),
				() => Response.json({ error: "run-unknown" }, { status: 409 }),
			]);
			await expect(reportBase(server.url, "machine", BASE, PUBLISHED, signal)).rejects.toThrow(
				"Chopin refused the base build request (HTTP 403).",
			);
			expect(server.posts).toEqual([PUBLISHED, failed]);
		}
		// Taken at a later try, after an answer that was lost: no failure follows.
		{
			await using server = chopin([() => new Response(null, { status: 502 }), confirmed({})]);
			await reportBase(server.url, "machine", BASE, PUBLISHED, signal);
			expect(server.posts).toEqual([PUBLISHED, PUBLISHED]);
		}
		// A build stopped while Chopin answers sends nothing more.
		{
			let stop = new AbortController();
			let posts: unknown[] = [];
			let server = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				async fetch(request) {
					posts.push(await request.json());
					stop.abort();
					return Response.json({ error: "attestation-invalid" }, { status: 403 });
				},
			});
			try {
				await expect(reportBase(server.url.origin, "machine", BASE, PUBLISHED, stop.signal)).rejects
					.toThrow();
				expect(posts).toEqual([PUBLISHED]);
			} finally {
				server.stop(true);
			}
		}
	},
	20_000,
);

test(
	"a report Chopin can't take yet is tried three times, a second and then two apart, and a stopped build reports nothing",
	async () => {
		let signal = new AbortController().signal;
		{
			await using server = chopin([
				() => new Response(null, { status: 503 }),
				() => new Response(null, { status: 502 }),
				confirmed({}),
			]);
			let started = performance.now();
			await reportBase(server.url, "machine", BASE, PUBLISHED, signal);
			expect(server.posts).toHaveLength(3);
			expect(performance.now() - started).toBeGreaterThanOrEqual(2_900);
		}
		{
			let unavailable = () => new Response(null, { status: 503 });
			await using server = chopin([
				unavailable,
				unavailable,
				unavailable,
				() => new Response(null, { status: 204 }),
			]);
			await expect(reportBase(server.url, "machine", BASE, PUBLISHED, signal)).rejects.toThrow();
			// Never taken: let go of as a failed build, so its lease is closed.
			expect(server.posts).toEqual([
				PUBLISHED,
				PUBLISHED,
				PUBLISHED,
				{ lease: PUBLISHED.lease, failed: true },
			]);
		}
		{
			await using server = chopin([confirmed({})]);
			await expect(reportBase(server.url, "machine", BASE, PUBLISHED, AbortSignal.abort())).rejects
				.toThrow();
			expect(server.posts).toEqual([]);
		}
	},
	20_000,
);
