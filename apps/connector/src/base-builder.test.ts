import { expect, setSystemTime, test } from "bun:test";
import { baseCheckpoint, baseEngineArgs, jobOf, refuseBaseBuild } from "./base-builder";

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
