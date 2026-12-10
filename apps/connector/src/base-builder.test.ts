import { expect, setSystemTime, test } from "bun:test";
import {
	baseCheckpoint,
	baseEngineArgs,
	imageSizeBytes,
	jobOf,
	poolBaseBuilder,
	refuseBaseBuild,
} from "./base-builder";
import type { PoolImage } from "./config";
import { createOutput } from "./output";
import type { Sandbox } from "./sandbox";

const attestation = { v: 1, keyId: "c".repeat(16), payload: "base", signature: "A".repeat(86) };

test("a base checkpoint keeps the helper's handle as the helper gave it", () => {
	for (let handle of ["builder-image-1.1", "builder-image-1.2", "opaque"]) {
		expect(baseCheckpoint({ handle, attestation, position: 1 })).toEqual({
			handle,
			attestation,
			position: 1,
		});
	}
	expect(baseCheckpoint({ handle: "builder-image-1.2", attestation, position: 2 })?.position)
		.toBe(2);
});

test("a base checkpoint without a handle, an attestation or a known position is refused", () => {
	for (
		let answer of [
			{ attestation, position: 1 },
			{ handle: "", attestation, position: 1 },
			{ handle: 7, attestation, position: 1 },
			{ handle: "builder-image-1.1", position: 1 },
			{ handle: "builder-image-1.1", attestation: "signed", position: 1 },
			{ handle: "builder-image-1.3", attestation, position: 3 },
			{ handle: "builder-image-1.1", attestation },
		]
	) {
		expect(baseCheckpoint(answer)).toBeUndefined();
	}
});

test("a base build calls the host snapshot CLI's host commands through the helper", () => {
	expect(baseEngineArgs(["checkpoint", "--image", "/srv/images/b.img"], "/run/pool/images.sock"))
		.toEqual([
			"host",
			"checkpoint",
			"--image",
			"/srv/images/b.img",
			"--mount-helper",
			"/run/pool/images.sock",
			"--json",
		]);
});

/**
 * A base build job as Chopin sends it at `serverNow` by its own clock, its lease `expiresInMs` long,
 * its clone and store credentials good for half an hour.
 */
function job(serverNow: number, expiresInMs: unknown = 60 * 60_000, sent = true) {
	let ends = serverNow + (typeof expiresInMs === "number" ? expiresInMs : 60 * 60_000);
	let half = new Date(serverNow + 30 * 60_000).toISOString();
	let leaseId = "6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b";
	let baseId = "0b6c8f1e-2f6d-4a3e-9c1d-7e5f4a3b2c1d";
	return {
		lease: { v: 1 },
		leaseId,
		baseId,
		commit: "a".repeat(40),
		os: "linux",
		image: "test-image",
		expiresAt: new Date(ends).toISOString(),
		...(sent ? { expiresInMs } : {}),
		repository: { id: "R_kgDOabc123", owner: "octo", name: "repo" },
		github: { token: "ghs_clone", expiresAt: half },
		store: {
			url: `https://account.blob.core.windows.net/snapshots/R_kgDOabc123/_bases/${baseId}`,
			host: "account.blob.core.windows.net",
			credential: { type: "azure-sas", sas: "sv=1", expiresAt: half },
		},
	};
}

test("a builder keeps a lease's whole hour whatever its own clock says", () => {
	let serverNow = Date.parse("2026-12-06T12:00:00Z");
	for (let skew of [-2_000, 2_000, -86_400_000]) {
		// This machine's clock runs `skew` ms off Chopin's; only the monotonic receipt time counts.
		setSystemTime(new Date(serverNow + skew));
		try {
			let received = 1_000;
			let taken = jobOf(job(serverNow), "test-image", received);
			expect(taken?.deadline, `${skew}`).toBe(received + 60 * 60_000);
			expect(taken?.clone.deadline, `${skew}`).toBe(received + 30 * 60_000);
			expect(taken?.store.deadline, `${skew}`).toBe(received + 30 * 60_000);
		} finally {
			setSystemTime();
		}
	}
});

test("a builder refuses a job without the time its lease has left, or with more than an hour", () => {
	let serverNow = Date.parse("2026-12-06T12:00:00Z");
	// This machine's clock agrees with Chopin's: only the time left decides.
	setSystemTime(new Date(serverNow));
	try {
		expect(jobOf(job(serverNow), "test-image", 0)).toBeDefined();
		expect(jobOf(job(serverNow, 60 * 60_000, false), "test-image", 0)).toBeUndefined();
		for (let left of [0, -1, 60 * 60_000 + 1, 1.5, "3600000", null]) {
			expect(jobOf(job(serverNow, left), "test-image", 0), String(left)).toBeUndefined();
		}
	} finally {
		setSystemTime();
	}
});

test("a builder takes a whole job as Chopin sent it, its deadlines on its own monotonic clock", () => {
	let serverNow = Date.parse("2026-12-06T12:00:00Z");
	let sent = job(serverNow);
	expect(jobOf(sent, "test-image", 1_000)).toEqual({
		lease: { v: 1 },
		leaseId: sent.leaseId,
		baseId: sent.baseId,
		commit: "a".repeat(40),
		expiresAt: serverNow + 60 * 60_000,
		deadline: 1_000 + 60 * 60_000,
		repository: "octo/repo",
		repositoryId: "R_kgDOabc123",
		clone: { token: "ghs_clone", deadline: 1_000 + 30 * 60_000 },
		store: {
			url: sent.store.url,
			credential: {
				type: "azure-sas",
				sas: "sv=1",
				expiresAt: new Date(serverNow + 30 * 60_000).toISOString(),
			},
			deadline: 1_000 + 30 * 60_000,
		},
	});
});

test("a builder refuses a job missing any part, or with any part it can't trust", () => {
	let serverNow = Date.parse("2026-12-06T12:00:00Z");
	let base = job(serverNow);
	let baseId = base.baseId;
	let later = new Date(serverNow + 61 * 60_000).toISOString();
	let before = new Date(serverNow - 1).toISOString();
	/** The job with one part changed, by its path; `undefined` removes it. */
	let changed = (path: string, value: unknown) => {
		let copy = structuredClone(base) as Record<string, unknown>;
		let keys = path.split(".");
		let holder = keys.slice(0, -1).reduce((at, key) => at[key] as Record<string, unknown>, copy);
		if (value === undefined) delete holder[keys.at(-1)!];
		else holder[keys.at(-1)!] = value;
		return copy;
	};
	let store = (url: string) => changed("store.url", url);
	let cases: Array<[string, unknown]> = [
		...[
			"lease",
			"leaseId",
			"baseId",
			"commit",
			"os",
			"image",
			"expiresAt",
			"repository",
			"github",
			"store",
		]
			.map(key => [`no ${key}`, changed(key, undefined)] as [string, unknown]),
		...[
			"repository.id",
			"repository.owner",
			"repository.name",
			"github.token",
			"github.expiresAt",
			"store.url",
			"store.host",
			"store.credential",
			"store.credential.type",
			"store.credential.sas",
			"store.credential.expiresAt",
		]
			.map(key => [`no ${key}`, changed(key, undefined)] as [string, unknown]),
		["a lease that isn't an object", changed("lease", "signed")],
		["a lease id that isn't a UUID", changed("leaseId", `x${base.leaseId}`)],
		["a lease id with more after it", changed("leaseId", `${base.leaseId}x`)],
		["a base id that isn't a UUID", changed("baseId", `${baseId}/..`)],
		["a short commit", changed("commit", "a".repeat(39))],
		["a commit with more after it", changed("commit", `${"a".repeat(40)}b`)],
		["an upper-case commit", changed("commit", "A".repeat(40))],
		["another OS", changed("os", "windows")],
		["another image", changed("image", "other-image")],
		["a repository id with a slash", changed("repository.id", "R_kg/DO")],
		["a repository id too long", changed("repository.id", "R".repeat(129))],
		["an owner of dots", changed("repository.owner", "..")],
		["a name with a slash", changed("repository.name", "repo/x")],
		["a clone token with a space", changed("github.token", "ghs clone")],
		["an empty clone token", changed("github.token", "")],
		["a clone credential past the lease", changed("github.expiresAt", later)],
		["a clone credential already over", changed("github.expiresAt", before)],
		["a store credential past the lease", changed("store.credential.expiresAt", later)],
		["a store credential already over", changed("store.credential.expiresAt", before)],
		["another credential type", changed("store.credential.type", "token")],
		["an empty SAS", changed("store.credential.sas", "")],
		[
			"a store over http",
			store(`http://account.blob.core.windows.net/snapshots/R_kgDOabc123/_bases/${baseId}`),
		],
		[
			"a store on another port",
			store(`https://account.blob.core.windows.net:8443/snapshots/R_kgDOabc123/_bases/${baseId}`),
		],
		[
			"a store URL with a user",
			store(`https://me@account.blob.core.windows.net/snapshots/R_kgDOabc123/_bases/${baseId}`),
		],
		[
			"a store URL with a query",
			store(`https://account.blob.core.windows.net/snapshots/R_kgDOabc123/_bases/${baseId}?sv=1`),
		],
		[
			"a store URL with a fragment",
			store(`https://account.blob.core.windows.net/snapshots/R_kgDOabc123/_bases/${baseId}#x`),
		],
		["a store that isn't blob storage", changed("store.host", "account.example.com")],
		[
			"a store for another repository",
			store(`https://account.blob.core.windows.net/snapshots/R_other/_bases/${baseId}`),
		],
		[
			"a store for another base",
			store(`https://account.blob.core.windows.net/snapshots/R_kgDOabc123/_bases/${base.leaseId}`),
		],
		[
			"a store deeper than a base",
			store(`https://account.blob.core.windows.net/snapshots/x/R_kgDOabc123/_bases/${baseId}`),
		],
		["a store on another host than it says", changed("store.host", "other.blob.core.windows.net")],
	];
	expect(jobOf(base, "test-image", 0)).toBeDefined();
	for (let [what, sent] of cases) expect(jobOf(sent, "test-image", 0), what).toBeUndefined();
	// A store that isn't on blob storage, though it says so of its host.
	let elsewhere = structuredClone(base);
	elsewhere.store.url = `https://account.example.com/snapshots/R_kgDOabc123/_bases/${baseId}`;
	elsewhere.store.host = "account.example.com";
	expect(jobOf(elsewhere, "test-image", 0)).toBeUndefined();
});

test("with snapshot encryption on, a builder takes its repository's base key from its job, and refuses a job whose key it can't read", () => {
	let serverNow = Date.parse("2026-12-06T12:00:00Z");
	let key = new Uint8Array(32).map((_, i) => i + 1);
	let sealed = (encryption: unknown) => ({ ...job(serverNow), encryption });
	let base = { version: 1, key: Buffer.from(key).toString("base64url") };
	expect(jobOf(sealed({ base }), "test-image", 0)?.encryption).toEqual({
		base: { version: 1, key },
	});
	// Without encryption, a job names no key.
	expect(jobOf(job(serverNow), "test-image", 0)).not.toHaveProperty("encryption");
	for (
		let [what, encryption] of [
			["no base key", {}],
			["a document's key beside it", { base, disk: base }],
			["a key that isn't 32 bytes", { base: { ...base, key: base.key.slice(0, 42) } }],
			["a key in another encoding", { base: { ...base, key: Buffer.from(key).toString("hex") } }],
			["no version", { base: { key: base.key } }],
			["version 0", { base: { ...base, version: 0 } }],
			["a field more", { base: { ...base, purpose: "base" } }],
			["not an object", "sealed"],
			["null", null],
		] as const
	) {
		expect(jobOf(sealed(encryption), "test-image", 0), what).toBeUndefined();
	}
});

test("a builder that can't use its job reports the build failed once, by its lease", async () => {
	let results: unknown[] = [];
	let server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: async request => {
			if (new URL(request.url).pathname === "/api/connector/base-build/result") {
				results.push(await request.json());
				return Response.json({ ok: true });
			}
			return new Response(null, { status: 404 });
		},
	});
	try {
		let signal = new AbortController().signal;
		let unusable = { ...job(Date.now(), 60 * 60_000, false) };
		await refuseBaseBuild(server.url.origin, "machine-credential", unusable, signal);
		expect(results).toEqual([{ lease: unusable.leaseId, failed: true }]);
		// One without a lease of its own has nothing to report.
		await refuseBaseBuild(server.url.origin, "machine-credential", { leaseId: "../x" }, signal);
		expect(results).toHaveLength(1);
	} finally {
		await server.stop(true);
	}
});

test(
	"a builder's report of a build it can't use is tried three times while Chopin can't take it, and no more",
	async () => {
		let answers: number[] = [];
		let posts = 0;
		let server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () => {
				posts++;
				return new Response(null, { status: answers.shift() ?? 503 });
			},
		});
		try {
			let signal = new AbortController().signal;
			let unusable = job(Date.now(), 60 * 60_000, false);
			// Taken at the third try, after two answers that say to try again.
			answers = [503, 502, 204];
			await refuseBaseBuild(server.url.origin, "machine-credential", unusable, signal);
			expect(posts).toBe(3);
			// Never taken: three tries, then it gives up, without throwing.
			posts = 0;
			answers = [];
			await refuseBaseBuild(server.url.origin, "machine-credential", unusable, signal);
			expect(posts).toBe(3);
			// Refused outright: once.
			posts = 0;
			answers = [409];
			await refuseBaseBuild(server.url.origin, "machine-credential", unusable, signal);
			expect(posts).toBe(1);
		} finally {
			await server.stop(true);
		}
	},
	20_000,
);

test.skipIf(process.platform !== "linux")(
	"only a Linux pool machine of one image, with the host tools, an MXC sandbox and a valid image size builds bases",
	() => {
		let built = (
			capabilities: string[],
			image: PoolImage = {},
			engine = "mxc",
		) => {
			let text = "";
			let stream = { isTTY: false, write: (value: string) => text += value };
			let builder = poolBaseBuilder({
				url: "http://127.0.0.1:1",
				machine: "machine-credential",
				image: {
					snapshotRoot: "/srv/snapshots",
					imageHelper: "/run/pool/images.sock",
					snapshotImageBytes: 4 * 1024 ** 3,
					...image,
				},
				capabilities,
				sandbox: { report: { engine } } as unknown as Sandbox,
				output: createOutput(stream, stream, {}),
			});
			return { builder, text };
		};
		// No image, or more than one: it builds none, and says nothing.
		for (let capabilities of [[], ["os:linux"], ["image:1", "image:2"], ["image:"]]) {
			expect(built(capabilities), capabilities.join(",")).toEqual({ builder: undefined, text: "" });
		}
		// No snapshot root (init took no --snapshot-root), or a sandbox other than MXC: none either.
		expect(built(["image:1"], { snapshotRoot: undefined })).toEqual({
			builder: undefined,
			text: "",
		});
		expect(built(["image:1"], {}, "bubblewrap")).toEqual({ builder: undefined, text: "" });
		// No image size, or a saved one the engine can't use: none, and the machine's log says how to set it.
		for (
			let size of [undefined, 1024, 1024 ** 3 - 4096, 1024 ** 3 + 1, 2 ** 60, 1024 ** 3 + 0.5]
		) {
			let { builder, text } = built(["image:1"], { snapshotImageBytes: size });
			expect(builder, String(size)).toBeUndefined();
			expect(text, String(size)).toContain("chopin init --snapshot-image-size SIZE");
		}
		// A size it can use, 1 GiB itself among them, gets past that check: what stops these is the host tools, which
		// aren't set up here.
		for (let size of [1024 ** 3, 4 * 1024 ** 3, 1024 ** 3 + 4096]) {
			let { builder, text } = built(["image:1"], { snapshotImageBytes: size });
			expect(builder, String(size)).toBeUndefined();
			expect(text, String(size)).not.toContain("--snapshot-image-size");
			expect(text, String(size)).toContain("The pool snapshot tools aren't usable");
		}
	},
);

test("init's --snapshot-image-size is whole bytes or whole GiB, in whole 4 KiB blocks, at least 1 GiB", () => {
	for (
		let [size, bytes] of [
			["1073741824", 1024 ** 3],
			["1GiB", 1024 ** 3],
			["64GiB", 64 * 1024 ** 3],
			["1073745920", 1024 ** 3 + 4096],
		] as const
	) {
		expect(imageSizeBytes(size), size).toBe(bytes);
	}
	// Only whole decimal digits count, so a sign, a space, hex or a fraction, which Number() would
	// take, is refused, as are other units and a size the engine can't use.
	for (
		let size of [
			"",
			"1024",
			String(1024 ** 3 - 4096),
			String(1024 ** 3 + 1),
			"0GiB",
			"01073741824",
			String(2 ** 60),
			"9999999999999999GiB",
			" 64GiB",
			"64GiB ",
			"64 GiB",
			"+4294967296",
			"0x100000000",
			"4294967296.0",
			"1.5GiB",
			"64gib",
			"64G",
			"64GB",
		]
	) {
		expect(imageSizeBytes(size), size).toBeUndefined();
	}
});

test.skipIf(process.platform !== "linux")(
	"a pool machine with guest machines builds in them whatever its sandbox, with no host image size or blueprint",
	() => {
		let text = "";
		let stream = { isTTY: false, write: (value: string) => text += value };
		let builder = poolBaseBuilder({
			url: "http://127.0.0.1:1",
			machine: "machine-credential",
			// No image size and no blueprint runner on the host: a guest has its prepared disk's size and
			// the tools disk's Atomic. The host tools are still checked, and these aren't set up.
			image: { snapshotRoot: "/srv/snapshots", imageHelper: "/run/pool/images.sock" },
			capabilities: ["image:1"],
			sandbox: { report: { engine: "bubblewrap" } } as unknown as Sandbox,
			output: createOutput(stream, stream, {}),
			guests: {
				cpus: 2,
				memoryMiB: 2048,
				startVm: () => Promise.reject(new Error("not started in this test")),
			},
		});
		expect(builder).toBeUndefined();
		expect(text).toContain("The pool snapshot tools aren't usable");
		expect(text).not.toContain("--snapshot-image-size");
		expect(text).not.toContain("blueprint runner");
	},
);
