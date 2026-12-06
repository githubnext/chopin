import { expect, test } from "bun:test";
import { reportSnapshotStatus, requestSnapshotGrant, snapshotAlias } from "./machine";
import { CONNECTOR_PROTOCOL_HEADER } from "@chopin/protocol/connector";

const path = "/api/connector/snapshot-store";
const document = "plan-doc";
const base = "base-1";
const host = "account1.blob.core.windows.net";
const expiresAt = Date.now() + 300_000;
const credential = {
	type: "azure-sas",
	sas: "test-grant",
	expiresAt: new Date(expiresAt).toISOString(),
};
const digest = "0".repeat(64);
const helperKeyId = "a".repeat(16);
function record(fields: Record<string, unknown>) {
	return {
		v: 1,
		keyId: "b".repeat(16),
		payload: Buffer.from(JSON.stringify({ purpose: "record", expiresAt, ...fields })).toString(
			"base64url",
		),
		signature: "A".repeat(86),
	};
}
function grant() {
	return {
		url: `https://${host}/snapshots/repo/${document}`,
		host,
		credential,
		chain: "planner-0",
		record: record({ document, generation: 4, digest, helperKeyId }),
		base: {
			id: base,
			contentId: `base-${"c".repeat(32)}`,
			rawSha256: digest,
			compactSha256: digest,
			url: `https://${host}/snapshots/repo/_bases/${base}`,
			host,
			credential,
			record: record({ baseId: base, digest, helperKeyId }),
		},
	};
}

function origin(handler: (request: Request) => Response | Promise<Response>) {
	return Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler });
}

function ask(url: URL) {
	return requestSnapshotGrant(
		url.origin,
		"machine-credential",
		"planner-credential",
		document,
		new AbortController().signal,
	);
}

test("a signed wake grant reaches only the Planner's own connector route", async () => {
	let given = grant();
	let server = origin(async request => {
		expect(new URL(request.url).pathname).toBe(path);
		expect(request.headers.get("authorization")).toBe("Bearer machine-credential");
		expect(request.headers.has(CONNECTOR_PROTOCOL_HEADER)).toBe(true);
		expect(await request.json()).toEqual({ planner: "planner-credential" });
		return Response.json(given);
	});
	try {
		expect(await ask(server.url)).toMatchObject({
			kind: "image",
			grant: { generation: 4, record: given.record, base: given.base },
		});
	} finally {
		await server.stop(true);
	}
});

test("when loss settlement is pending, the connector gets a wait, not permission to start fresh", async () => {
	let server = origin(() =>
		Response.json({ error: "snapshot-settlement-pending" }, {
			status: 503,
			headers: { "Retry-After": "2" },
		})
	);
	try {
		expect(await ask(server.url)).toEqual({
			kind: "pending",
			reason: "settlement-pending",
			retryAfterMs: 2000,
		});
	} finally {
		await server.stop(true);
	}
});

/** A grant request Chopin refused, with its HTTP status. */
function refused(status: number) {
	return { refused: "snapshot-grant-refused", status };
}

test("each answer Chopin gives a grant request means one thing to the connector", async () => {
	for (
		let [status, body, headers, means] of [
			[404, { error: "not-found" }, {}, { kind: "legacy" }],
			[404, { error: "snapshot-unsupported-os" }, {}, { kind: "legacy" }],
			[409, { error: "snapshot-launch-legacy" }, {}, { kind: "legacy" }],
			[503, { error: "snapshot-settlement-pending" }, {}, {
				kind: "pending",
				reason: "settlement-pending",
			}],
			[503, { error: "snapshot-base-unavailable" }, { "Retry-After": "300" }, {
				kind: "pending",
				reason: "base-unavailable",
				retryAfterMs: 300_000,
			}],
			[503, { error: "snapshot-store-unavailable" }, { "Retry-After": "0" }, {
				kind: "pending",
				reason: "store-unavailable",
				retryAfterMs: 0,
			}],
			// Chopin couldn't open the document's key now: it asks again after the wait, never starts fresh.
			[503, { error: "snapshot-keys-unavailable" }, { "Retry-After": "30" }, {
				kind: "pending",
				reason: "keys-unavailable",
				retryAfterMs: 30_000,
			}],
			// A wait it can't read is no wait at all: it asks again on its own schedule.
			[503, { error: "snapshot-store-unavailable" }, { "Retry-After": "soon" }, {
				kind: "pending",
				reason: "store-unavailable",
			}],
			[503, { error: "snapshot-store-unavailable" }, { "Retry-After": "123456" }, {
				kind: "pending",
				reason: "store-unavailable",
			}],
			// Anything else is a refusal, never a fresh start.
			[404, { error: "run-unknown" }, {}, refused(404)],
			[409, { error: "snapshot-alias-unavailable" }, {}, refused(409)],
			// This machine said it can't keep keys in memory alone now: refused, saying so.
			[409, { error: "snapshot-keys-unfit" }, {}, { refused: "snapshot-keys-unfit", status: 409 }],
			[409, { error: "not-found" }, {}, refused(409)],
			[503, { error: "snapshot-launch-legacy" }, {}, refused(503)],
			[503, {}, {}, refused(503)],
			[403, { error: "machine-revoked" }, {}, refused(403)],
			[500, { error: "snapshot-settlement-pending" }, {}, refused(500)],
		] as Array<[number, Record<string, unknown>, Record<string, string>, object]>
	) {
		let server = origin(() => Response.json(body, { status, headers }));
		try {
			let what = `${status} ${JSON.stringify(body)} ${JSON.stringify(headers)}`;
			let answer: object = await ask(server.url).catch((
				error: { code?: unknown; status?: unknown },
			) => ({
				refused: error.code,
				status: error.status,
			}));
			expect(answer, what).toEqual(means);
		} finally {
			await server.stop(true);
		}
	}
	// A grant it can't read, or no answer at all, is an error of its own.
	let invalid = origin(() => Response.json({ chain: "planner-0" }));
	try {
		await expect(ask(invalid.url)).rejects.toMatchObject({ code: "snapshot-grant-invalid" });
	} finally {
		await invalid.stop(true);
	}
	let gone = origin(() => new Response(null));
	let url = gone.url;
	await gone.stop(true);
	await expect(ask(url)).rejects.toMatchObject({ code: "snapshot-grant-unreachable" });
});

test("a redirected grant request never sends the machine or Planner credential to the target", async () => {
	let redirected = 0;
	let target = origin(() => {
		redirected++;
		return new Response("unexpected");
	});
	let server = origin(() => Response.redirect(target.url, 307));
	try {
		await expect(ask(server.url)).rejects.toThrow("Can't reach Chopin");
		expect(redirected).toBe(0);
	} finally {
		await server.stop(true);
		await target.stop(true);
	}
});

test("a grant cannot substitute another document's storage prefix", async () => {
	let server = origin(() =>
		Response.json({ ...grant(), url: `https://${host}/snapshots/repo/other` })
	);
	try {
		await expect(ask(server.url)).rejects.toThrow("invalid snapshot grant");
	} finally {
		await server.stop(true);
	}
});

test("a grant restores a saved point only after a newer head it names, and an odd restore is no grant", async () => {
	for (
		let [rollback, read] of [
			[{ head: 7 }, { head: 7 }],
			[{ head: 4 }, "invalid"],
			[{ head: 3 }, "invalid"],
			[{ head: "7" }, "invalid"],
			[{ head: 7, from: 1 }, "invalid"],
			[7, "invalid"],
		] as const
	) {
		let server = origin(() => Response.json({ ...grant(), rollback }));
		try {
			let answer = await ask(server.url).catch(() => "invalid" as const);
			let outcome = answer === "invalid" || answer.kind !== "image"
				? "invalid"
				: answer.grant.rollback;
			expect([rollback, outcome]).toEqual([rollback, read]);
		} finally {
			await server.stop(true);
		}
	}
});

test("a grant carries the document's key and its repository's base key only as 32 bytes with a version each, and a key it can't read is no grant", async () => {
	let key = Buffer.alloc(32, 7).toString("base64url");
	let other = Buffer.alloc(32, 9).toString("base64url");
	let base = { version: 1, key: other };
	for (
		let [encryption, read] of [
			[undefined, undefined],
			[{ disk: { version: 2, key }, base }, {
				disk: { version: 2, key: new Uint8Array(32).fill(7) },
				base: { version: 1, key: new Uint8Array(32).fill(9) },
			}],
			// Sealed bases can't be read without their own key: no grant, never one with the disk key alone.
			[{ disk: { version: 1, key } }, "invalid"],
			[{ disk: { version: 1, key: Buffer.alloc(31, 7).toString("base64url") }, base }, "invalid"],
			[{ disk: { version: 0, key }, base }, "invalid"],
			[{ disk: { version: 1, key, extra: true }, base }, "invalid"],
			[{ disk: { version: 1, key: `${key}=` }, base }, "invalid"],
			[{ disk: { version: 1, key }, base: { version: 1, key: `${other}=` } }, "invalid"],
			[{ disk: { version: 1, key }, base, memory: base }, "invalid"],
			[{}, "invalid"],
			["key", "invalid"],
		] as const
	) {
		let server = origin(() =>
			Response.json({ ...grant(), ...(encryption === undefined ? {} : { encryption }) })
		);
		try {
			let answer = await ask(server.url).catch(() => "invalid" as const);
			let outcome = answer === "invalid" || answer.kind !== "image"
				? "invalid"
				: answer.grant.encryption;
			expect([encryption, outcome]).toEqual([encryption, read]);
		} finally {
			await server.stop(true);
		}
	}
});

test("a grant's base says the commit it was built from, and only a full commit hash counts", async () => {
	for (
		let [commit, read] of [
			["e".repeat(40), "e".repeat(40)],
			["E".repeat(40), undefined],
			["e".repeat(39), undefined],
			["../../e", undefined],
		] as const
	) {
		let given = grant();
		let server = origin(() => Response.json({ ...given, base: { ...given.base, commit } }));
		try {
			let answer = await ask(server.url);
			expect(answer.kind).toBe("image");
			expect(answer.kind === "image" ? answer.grant.base.commit : "none").toBe(read);
		} finally {
			await server.stop(true);
		}
	}
});

test("a Planner woken from its base tells Chopin both commits when its branch moved on", async () => {
	let bodies: unknown[] = [];
	let server = origin(async request => {
		bodies.push(await request.json());
		return new Response(null, { status: 204 });
	});
	try {
		let signal = new AbortController().signal;
		let at = server.url.origin;
		await reportSnapshotStatus(at, "machine-credential", "planner-credential", "ready", signal);
		await reportSnapshotStatus(at, "machine-credential", "planner-credential", "ready", signal, {
			baseCommit: "a".repeat(40),
			head: "b".repeat(40),
		});
		expect(bodies).toEqual([
			{ planner: "planner-credential", state: "ready" },
			{
				planner: "planner-credential",
				state: "ready",
				baseCommit: "a".repeat(40),
				head: "b".repeat(40),
			},
		]);
	} finally {
		await server.stop(true);
	}
});

test("a restore's report names the saved point it restored, asks again while Chopin waits for its store, and fails on a refusal", async () => {
	let asked: unknown[] = [];
	let answers = [
		() =>
			Response.json({ error: "snapshot-settlement-pending" }, {
				status: 503,
				headers: { "Retry-After": "0" },
			}),
		() => Response.json({ generation: 4 }),
		() => Response.json({ error: "snapshot-rollback-changed" }, { status: 409 }),
	];
	let server = origin(async request => {
		expect(new URL(request.url).pathname).toBe("/api/connector/snapshot-store/rollback");
		asked.push(await request.json());
		return answers.shift()!();
	});
	try {
		let report = snapshotAlias(server.url.origin, "machine-credential", "planner-credential");
		let signal = new AbortController().signal;
		await report.restored(4, 1, signal);
		expect(asked).toEqual([
			{ planner: "planner-credential", from: 1, generation: 4 },
			{ planner: "planner-credential", from: 1, generation: 4 },
		]);
		await expect(report.restored(4, 1, signal)).rejects.toThrow(
			"Chopin didn't confirm the restored saved point.",
		);
		expect(asked).toHaveLength(3);
	} finally {
		await server.stop(true);
	}
});
