import { expect, test } from "bun:test";
import { requestSnapshotGrant } from "./machine";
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
