import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import {
	CONNECTOR_POOL_HEADER,
	CONNECTOR_PROTOCOL_HEADER,
	CONNECTOR_VERSION_HEADER,
} from "@chopin/protocol/connector";
import { CONNECTOR_PROTOCOL, VERSION } from "./version";
import { pair, snapshotPairingEnabled, vmIdentity } from "./machine";
import { createOutput } from "./output";

const RESOURCE_ID = "/subscriptions/479660e3-f962-4d06-8206-a5854ef0d862/resourceGroups/pool"
	+ "/providers/Microsoft.Compute/virtualMachines/linux-01";
const CONNECTOR = join(import.meta.dir, "testing", "chopin-on-host.ts");
const AZURE_TOKEN = "azure-token-never-stored";
const DOCUMENT = { encoding: "pkcs7", signature: "azure-document-never-stored" };
const PUBLIC_KEY = "p-aOmPXFqGcMFWaz3Qgj5NWL04JDfF5bMIRcSuD22jU";
const PROOF = "A".repeat(86);
const MACHINE_TOKEN = `chopin_m_${"T".repeat(43)}`;
const VERSION_PATH = "/api/connector/version";
const VERSION_ENVELOPE = { protocol: { min: 2, max: CONNECTOR_PROTOCOL }, version: VERSION };
const CHALLENGE_PATH = "/api/connector/pair-challenges";
const PAIR_PATH = "/api/connector/pairings";
const KEY_CHALLENGE_PATH = "/api/connector/register-key-challenges";
const KEY_PATH = "/api/connector/register-key";
const CONNECTION_PATH = "/api/connector/connections";

function helperReply(request: { op: string }) {
	let { op } = request;
	let publicKey = { publicKey: PUBLIC_KEY, keyId: "1b2d300542522717" };
	let value = op === "identity-token"
		? { token: AZURE_TOKEN, attested: DOCUMENT }
		: op === "register-key"
		? { ...publicKey, attested: DOCUMENT, proof: PROOF }
		: publicKey;
	return `${JSON.stringify({ ok: true, op, ...value })}\n`;
}

function envelope(fields: Record<string, unknown>, expiresAt: number) {
	return {
		v: 1,
		keyId: "1b2d300542522717",
		payload: Buffer.from(JSON.stringify({ ...fields, expiresAt })).toString("base64url"),
		signature: PROOF,
	};
}

type Call = {
	path: string;
	body: string;
	headers: Headers;
	at: number;
};

/** A helper reply that resets the connection without a word, as a helper its service killed leaves it. */
const RESET = Symbol("reset");

let cleanup: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
	for (let close of cleanup.splice(0).toReversed()) await close();
});

async function poolImage(options: {
	reply?: (request: { op: string; challenge?: unknown }) => string | typeof RESET | undefined;
	version?: () => Response;
	challenge?: () => Response | undefined;
	pair?: (call: Call, setIdleTimeout: (seconds: number) => void) => Response;
	register?: (call: Call) => Response;
	lifetimeMs?: number;
	connectTimeoutMs?: number;
} = {}) {
	let home = await mkdtemp(join(tmpdir(), "chopin-pair-"));
	cleanup.push(() => rm(home, { recursive: true, force: true }));
	let socketPath = join(home, "helper.sock");
	let helperRequests: Array<{ op: string; challenge?: unknown }> = [];
	let helper = createServer(socket => {
		let line = "";
		socket.on("data", bytes => {
			line += bytes.toString("utf8");
			if (!line.endsWith("\n")) return;
			let request = JSON.parse(line);
			helperRequests.push(request);
			let reply = (options.reply ?? helperReply)(request);
			if (reply === RESET) socket.resetAndDestroy();
			else if (reply !== undefined) socket.end(reply);
		});
	});
	await new Promise<void>((resolve, reject) => {
		helper.once("error", reject);
		helper.listen(socketPath, resolve);
	});
	cleanup.push(() => new Promise<void>(resolve => helper.close(() => resolve())));
	let calls: Call[] = [];
	let pairChallenge: ReturnType<typeof envelope> | undefined;
	let keyChallenges: Array<ReturnType<typeof envelope>> = [];
	let interrupt: (() => void) | undefined;
	let chopin = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request, host) {
			let path = new URL(request.url).pathname;
			if (path === "/connector/mcp") {
				let server = new Server({ name: "test-server", version: "1" }, {
					capabilities: { tools: {} },
				});
				server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [] }));
				server.setRequestHandler(CallToolRequestSchema, ({ params }) => {
					if (params.name === "wait_for_work") interrupt?.();
					return { content: [{ type: "text", text: "{}" }] };
				});
				let transport = new WebStandardStreamableHTTPServerTransport({
					sessionIdGenerator: undefined,
					enableJsonResponse: true,
				});
				await server.connect(transport);
				return transport.handleRequest(request);
			}
			let call = {
				path,
				headers: request.headers,
				at: performance.now(),
				body: await request.text(),
			};
			calls.push(call);
			if (path === VERSION_PATH) {
				return options.version?.()
					?? Response.json({
						...VERSION_ENVELOPE,
						snapshotImages: true,
						snapshotImagesOs: ["linux"],
					});
			}
			if (path === CHALLENGE_PATH) {
				let refusal = options.challenge?.();
				if (refusal) return refusal;
				pairChallenge = envelope(
					{ purpose: "pair", nonce: "0123456789", resourceId: RESOURCE_ID },
					Date.now() + (options.lifetimeMs ?? 5 * 60_000),
				);
				return Response.json({ challenge: pairChallenge });
			}
			if (path === PAIR_PATH) {
				return options.pair?.(call, seconds => host.timeout(request, seconds))
					?? Response.json({ token: MACHINE_TOKEN });
			}
			if (path === KEY_CHALLENGE_PATH) {
				let challenge = envelope({
					purpose: "register-key",
					nonce: String(5123456789 + keyChallenges.length),
					machineId: "machine-01",
					publicKey: PUBLIC_KEY,
				}, Date.now() + 5 * 60_000);
				keyChallenges.push(challenge);
				return Response.json({ challenge });
			}
			if (path === KEY_PATH) return options.register?.(call) ?? new Response(null, { status: 204 });
			if (path === CONNECTION_PATH) return Response.json({ token: "connection" });
			return new Response(null, { status: 404 });
		},
	});
	cleanup.push(() => chopin.stop(true));
	let url = `http://127.0.0.1:${chopin.port}`;
	return {
		url,
		helperRequests,
		calls,
		keyChallenges,
		socketPath,
		pairChallenge: () => pairChallenge,
		onWait: (handler: () => void) => {
			interrupt = handler;
		},
		stored: () => readFile(join(home, "machine.json"), "utf8"),
		/**
		 * `chopin connect` at the VM's first boot, through the image helper at `helper` with this VM's
		 * resource ID, unless either is `""`.
		 */
		async connect(
			flags: string[] = [],
			env: Record<string, string> = {},
			{ helper = socketPath, resourceId = RESOURCE_ID } = {},
		) {
			let child = Bun.spawn([
				process.execPath,
				"--no-env-file",
				CONNECTOR,
				"connect",
				"--attest",
				"https://management.azure.com/",
				"--capability",
				"size:8",
				...helper ? ["--image-helper", helper] : [],
				...resourceId ? ["--pool-resource-id", resourceId] : [],
				...flags,
				"--",
				process.execPath,
				"--version",
			], {
				env: {
					...process.env,
					CHOPIN_URL: url,
					CHOPIN_HOME: home,
					CHOPIN_POOL_KEY: "",
					...env,
				},
				stdout: "pipe",
				stderr: "pipe",
				timeout: options.connectTimeoutMs ?? 7_000,
				killSignal: "SIGKILL",
			});
			cleanup.push(() => child.kill("SIGKILL"));
			interrupt = () => child.kill("SIGINT");
			let [code, stdout, stderr] = await Promise.all([
				child.exited,
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
			]);
			return { code, stdout, stderr };
		},
	};
}

test.skipIf(process.platform !== "win32").each(
	[
		["Linux only", ["linux"], "Chopin refused this VM's attested identity", true],
		["Windows included", ["linux", "windows"], "which is only available on Linux", false],
	] as const,
)(
	"Windows uses legacy pairing only when snapshot pairing does not apply (%s)",
	async (_label, os, message, legacy) => {
		let requests: Array<[string, string]> = [];
		let chopin = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				let path = new URL(request.url).pathname;
				requests.push([path, await request.text()]);
				if (path === VERSION_PATH) {
					return Response.json({
						...VERSION_ENVELOPE,
						snapshotImages: true,
						snapshotImagesOs: os,
					});
				}
				return Response.json({ error: "attestation-invalid" }, { status: 403 });
			},
		});
		cleanup.push(() => chopin.stop(true));
		await expect(pair({
			url: `http://127.0.0.1:${chopin.port}`,
			label: "windows-01",
			directory: tmpdir(),
			output: createOutput(),
			signal: new AbortController().signal,
			attestation: { legacy: async () => AZURE_TOKEN },
		})).rejects.toThrow(message);
		expect(requests).toEqual(
			legacy
				? [[VERSION_PATH, ""], [PAIR_PATH, `{"pool":true,"attestation":"${AZURE_TOKEN}"}`]]
				: [[VERSION_PATH, ""]],
		);
	},
);

test.skipIf(process.platform !== "linux").each(
	[
		[
			"snapshot pairing on",
			{ ...VERSION_ENVELOPE, snapshotImages: true, snapshotImagesOs: ["linux"] },
			true,
		],
		["snapshot pairing off", { ...VERSION_ENVELOPE, snapshotImages: false }, false],
	] as const,
)(
	"with the VM's metadata service closed to the connector's account, --attest pairs only through the image helper (%s)",
	async (_label, version, pairs) => {
		// The metadata service as a pool image that allows it to root alone shows it to the
		// connector's account: every connection is refused.
		let metadataRequests = 0;
		let metadata = createServer(socket => {
			metadataRequests++;
			socket.destroy();
		});
		await new Promise<void>(resolve => metadata.listen(0, "127.0.0.1", resolve));
		cleanup.push(() => new Promise<void>(resolve => metadata.close(() => resolve())));
		let port = (metadata.address() as { port: number }).port;
		let image = await poolImage({ version: () => Response.json(version) });
		let paired = pair({
			url: image.url,
			label: "linux-01",
			directory: await mkdtemp(join(tmpdir(), "chopin-pair-")),
			output: createOutput(),
			signal: new AbortController().signal,
			attestation: {
				legacy: () =>
					vmIdentity("https://management.azure.com/", {
						endpoint: `http://127.0.0.1:${port}`,
						timeoutMs: 2_000,
					}),
				helperPath: image.socketPath,
				resourceId: RESOURCE_ID,
			},
		});
		if (pairs) {
			expect(await paired).toBe(MACHINE_TOKEN);
			expect(metadataRequests).toBe(0);
			expect(image.helperRequests.map(request => request.op)).toEqual(["identity-token"]);
			expect(image.calls.map(call => call.path)).toEqual([VERSION_PATH, CHALLENGE_PATH, PAIR_PATH]);
		} else {
			// Without snapshot pairing the connector asks the metadata service itself, which a
			// root-only rule refuses: it says so, and pairs nothing.
			await expect(paired).rejects.toThrow("couldn't get this VM's identity");
			expect(metadataRequests).toBe(1);
			expect(image.helperRequests).toEqual([]);
			expect(image.calls.map(call => call.path)).toEqual([VERSION_PATH]);
		}
	},
);

test.skipIf(process.platform !== "linux")(
	"an already used pairing token stops the VM join without another helper call",
	async () => {
		let image = await poolImage({
			reply: () => '{"ok":false,"code":"paired","message":"private reply text"}\n',
		});
		let result = await image.connect();
		expect(result.code, result.stderr).toBe(3);
		expect(result.stderr).toBe(
			"this VM's pairing token was already used; the scaler replaces this VM\n",
		);
		expect(result.stdout).not.toContain("private reply text");
		expect(image.helperRequests.map(request => request.op)).toEqual(["identity-token"]);
		expect(image.calls.map(call => call.path)).toEqual([VERSION_PATH, CHALLENGE_PATH]);
	},
);

test.skipIf(process.platform !== "linux")(
	"snapshot pairing registers the helper key before opening a connection",
	async () => {
		let image = await poolImage();
		let result = await image.connect();
		expect(result.code, result.stderr).toBe(0);
		expect(image.calls.map(call => call.path)).toEqual([
			VERSION_PATH,
			CHALLENGE_PATH,
			PAIR_PATH,
			KEY_CHALLENGE_PATH,
			KEY_PATH,
			"/api/connector/machine-store",
			CONNECTION_PATH,
		]);
		let challenge = image.pairChallenge();
		let [keyChallenge] = image.keyChallenges;
		expect(image.helperRequests).toEqual([
			{ op: "identity-token", challenge },
			{ op: "public-key" },
			{ op: "register-key", challenge: keyChallenge },
		]);
		let [, issue, pair, askKey, registerKey] = image.calls;
		expect(JSON.parse(issue!.body)).toEqual({ resourceId: RESOURCE_ID });
		expect(JSON.parse(pair!.body)).toEqual({
			pool: true,
			attestation: AZURE_TOKEN,
			challenge,
			document: DOCUMENT,
		});
		expect(JSON.parse(askKey!.body)).toEqual({ publicKey: PUBLIC_KEY });
		expect(JSON.parse(registerKey!.body)).toEqual({
			challenge: keyChallenge,
			document: DOCUMENT,
			proof: PROOF,
		});
		for (let call of image.calls) {
			expect(call.headers.get(CONNECTOR_PROTOCOL_HEADER)).toBe(String(CONNECTOR_PROTOCOL));
			expect(call.headers.get(CONNECTOR_VERSION_HEADER)).toBe(VERSION);
		}
		expect(pair!.headers.get(CONNECTOR_POOL_HEADER)).toBe("1");
		expect(pair!.headers.get("authorization")).toBeNull();
		expect(askKey!.headers.get("authorization")).toBe(`Bearer ${MACHINE_TOKEN}`);
		expect(registerKey!.headers.get("authorization")).toBe(`Bearer ${MACHINE_TOKEN}`);
		let saved = await image.stored();
		expect(saved).toContain(MACHINE_TOKEN);
		expect(saved).not.toContain("helperKeyPending");
		for (let secret of [AZURE_TOKEN, DOCUMENT.signature]) {
			expect(saved + result.stdout + result.stderr).not.toContain(secret);
		}
	},
);

test.skipIf(process.platform !== "linux").each(
	[
		["", "Make the image again with chopin init --image-helper SOCKET", [VERSION_PATH]],
		// A socket that isn't there is refused once Chopin reports snapshot images on for this OS.
		["missing", "isn't there, or isn't one only root could have placed", [VERSION_PATH]],
	] as const,
)(
	"advertised snapshot pairing fails closed without a usable helper (%s)",
	async (setting, message, paths) => {
		let image = await poolImage();
		let result = await image.connect([], {}, {
			helper: setting ? `${image.socketPath}.missing` : "",
		});
		expect(result.code).toBe(1);
		expect(result.stderr).toContain(message);
		expect(image.calls.map(call => call.path)).toEqual([...paths]);
		expect(image.helperRequests).toEqual([]);
	},
);

test.skipIf(process.platform !== "linux")(
	"an oversized server version reply stops pairing before any identity request",
	async () => {
		let image = await poolImage({
			version: () => Response.json({ snapshotImages: true, padding: "x".repeat(32 * 1024) }),
		});
		let result = await image.connect();
		expect(result.code).toBe(1);
		expect(result.stderr).toContain("Chopin returned an oversized pool pairing reply");
		expect(image.calls.map(call => call.path)).toEqual([VERSION_PATH]);
		expect(image.helperRequests).toEqual([]);
	},
);

test.skipIf(process.platform !== "linux")(
	"the connector does not pair when the provisioned resource ID is missing",
	async () => {
		let image = await poolImage();
		let result = await image.connect([], {}, { resourceId: "" });
		expect(result.code).toBe(1);
		expect(result.stderr).toContain("Pass --pool-resource-id RESOURCE_ID from VM provisioning.");
		expect(image.calls.map(call => call.path)).toEqual([VERSION_PATH]);
		expect(image.helperRequests).toEqual([]);
	},
);

test.skipIf(process.platform !== "linux").each(
	[
		[
			"metadata unavailable",
			'{"ok":false,"code":"imds-unavailable","message":"private reply text"}\n',
			"couldn't reach Azure metadata",
		],
		["malformed JSON", "{private reply text\n", "returned an invalid reply"],
		["closed without answering", "", "The pool image helper ended without answering."],
		["killed mid-request", RESET, "The pool image helper ended without answering."],
		[
			"ended mid-reply",
			'{"ok":true,"op":"private reply text',
			"The pool image helper ended without answering.",
		],
		[
			"extra reply line",
			'{"ok":true,"op":"identity-token"}\nprivate reply text\n',
			"returned an invalid reply",
		],
		["timeout", undefined, "The pool image helper didn't answer within 1 s."],
	] as const,
)(
	"the connector stops without posting proof when the helper fails (%s)",
	async (_label, reply, message) => {
		let image = await poolImage({ reply: () => reply, lifetimeMs: 1_200 });
		let result = await image.connect();
		expect(result.code, result.stderr).toBe(1);
		expect(result.stderr).toContain(message);
		expect(result.stdout + result.stderr).not.toContain("private reply text");
		expect(image.helperRequests.map(request => request.op)).toEqual(["identity-token"]);
		expect(image.calls.map(call => call.path)).toEqual([VERSION_PATH, CHALLENGE_PATH]);
	},
);

test.skipIf(process.platform !== "linux")(
	"the first boot waits for its challenge when the scaler is late or Chopin is busy",
	async () => {
		let refusals = [
			{ status: 503, error: "attestation-not-registered" },
			{ status: 429, error: "attestation-busy" },
			{ status: 503, error: "attestation-busy" },
		];
		let helperCallsAtIssuance: number[] = [];
		let image = await poolImage({
			connectTimeoutMs: 12_000,
			challenge: () => {
				helperCallsAtIssuance.push(image.helperRequests.length);
				let refusal = refusals.shift();
				if (refusal) {
					return Response.json({ error: refusal.error }, {
						status: refusal.status,
						headers: { "Retry-After": "1" },
					});
				}
			},
		});
		let result = await image.connect();
		expect(result.code, result.stderr).toBe(0);
		expect(helperCallsAtIssuance).toEqual([0, 0, 0, 0]);
		let issues = image.calls.filter(call => call.path === CHALLENGE_PATH);
		expect(issues).toHaveLength(4);
		for (let issue of issues) expect(JSON.parse(issue.body)).toEqual({ resourceId: RESOURCE_ID });
		expect(issues[1]!.at - issues[0]!.at).toBeGreaterThanOrEqual(990);
		expect(issues[2]!.at - issues[1]!.at).toBeGreaterThanOrEqual(990);
		expect(issues[3]!.at - issues[2]!.at).toBeGreaterThanOrEqual(990);
	},
	15_000,
);

test.skipIf(process.platform !== "linux").each(
	[
		[
			"not registered",
			503,
			"attestation-not-registered",
			"Chopin has no usable pairing registration for this VM's resource ID: the scaler hasn't registered it, the server's pool settings (CHOPIN_POOL_ATTESTATION_RESOURCES and CHOPIN_POOL_ATTESTATION_WINDOWS_RESOURCES) don't allow it, or it already paired once, even without getting its token, and can't pair again.",
		],
		["busy", 429, "attestation-busy", "Chopin didn't issue a pairing challenge in time."],
	] as const,
)(
	"a challenge wait beyond the first-boot budget stops without contacting the helper, saying why (%s)",
	async (_label, status, error, said) => {
		let image = await poolImage({
			challenge: () => Response.json({ error }, { status, headers: { "Retry-After": "180" } }),
		});
		let result = await image.connect();
		expect(result.code).toBe(1);
		expect(result.stderr).toContain(said);
		expect(image.calls.map(call => call.path)).toEqual([VERSION_PATH, CHALLENGE_PATH]);
		expect(image.helperRequests).toEqual([]);
	},
);

test.skipIf(process.platform !== "linux")(
	"timed refusals wait and replay the same proof without calling the helper again",
	async () => {
		let refusals = ["attestation-not-registered", "attestation-clock"];
		let image = await poolImage({
			pair: () => {
				let error = refusals.shift();
				let retryAfter = error === "attestation-clock"
					? new Date(Math.ceil((Date.now() + 1_000) / 1_000) * 1_000).toUTCString()
					: "1";
				return error
					? Response.json({ error }, { status: 503, headers: { "Retry-After": retryAfter } })
					: Response.json({ token: MACHINE_TOKEN });
			},
		});
		let result = await image.connect();
		expect(result.code, result.stderr).toBe(0);
		let posts = image.calls.filter(call => call.path === PAIR_PATH);
		expect(posts).toHaveLength(3);
		expect(posts[1]!.body).toBe(posts[0]!.body);
		expect(posts[2]!.body).toBe(posts[0]!.body);
		expect(posts[1]!.at - posts[0]!.at).toBeGreaterThanOrEqual(990);
		expect(posts[2]!.at - posts[1]!.at).toBeGreaterThanOrEqual(990);
		expect(image.helperRequests.map(request => request.op)).toEqual([
			"identity-token",
			"public-key",
			"register-key",
		]);
	},
	10_000,
);

test.skipIf(process.platform !== "linux")(
	"a Retry-After beyond the signed expiry does not cause another pairing attempt",
	async () => {
		let image = await poolImage({
			lifetimeMs: 2_000,
			pair: () =>
				Response.json({ error: "attestation-clock" }, {
					status: 503,
					headers: { "Retry-After": "5" },
				}),
		});
		let result = await image.connect();
		expect(result.code, result.stderr).toBe(1);
		expect(result.stderr).toContain("can't be retried in time");
		expect(image.calls.map(call => call.path)).toEqual([VERSION_PATH, CHALLENGE_PATH, PAIR_PATH]);
		expect(image.helperRequests.map(request => request.op)).toEqual(["identity-token"]);
	},
);

test.skipIf(process.platform !== "linux")(
	"an HTTP-date Retry-After beyond the signed expiry prevents another pairing attempt",
	async () => {
		let image = await poolImage({
			lifetimeMs: 2_500,
			pair: () =>
				new Response(null, {
					status: 429,
					headers: {
						"Retry-After": new Date(Date.now() + 20_000).toUTCString(),
					},
				}),
		});
		let result = await image.connect();
		expect(result.code).toBe(1);
		expect(result.stderr).toContain("can't be retried in time");
		expect(image.calls.map(call => call.path)).toEqual([VERSION_PATH, CHALLENGE_PATH, PAIR_PATH]);
		expect(image.helperRequests.map(request => request.op)).toEqual(["identity-token"]);
	},
);

test.skipIf(process.platform !== "linux")(
	"a malformed Retry-After does not cause the pairing proof to be sent again",
	async () => {
		let image = await poolImage({
			lifetimeMs: 2_500,
			pair: () => new Response(null, { status: 429, headers: { "Retry-After": "1.5" } }),
		});
		let result = await image.connect();
		expect(result.code).toBe(1);
		expect(image.calls.map(call => call.path)).toEqual([VERSION_PATH, CHALLENGE_PATH, PAIR_PATH]);
		expect(image.helperRequests.map(request => request.op)).toEqual(["identity-token"]);
	},
);

test.skipIf(process.platform !== "linux")(
	"a pairing response that stalls after its headers stops at the signed expiry",
	async () => {
		let image = await poolImage({
			lifetimeMs: 1_200,
			pair: () =>
				new Response(
					new ReadableStream({
						start(controller) {
							controller.enqueue(new TextEncoder().encode(`{"token":"${AZURE_TOKEN}`));
						},
					}),
				),
		});
		let result = await image.connect();
		expect(result.code, result.stderr).toBe(1);
		expect(result.stderr).toContain("Chopin didn't answer the pool pairing request in time");
		expect(result.stdout + result.stderr).not.toContain(AZURE_TOKEN);
		await expect(image.stored()).rejects.toMatchObject({ code: "ENOENT" });
		expect(image.calls.map(call => call.path)).toEqual([VERSION_PATH, CHALLENGE_PATH, PAIR_PATH]);
		expect(image.helperRequests.map(request => request.op)).toEqual(["identity-token"]);
	},
	10_000,
);

test.skipIf(process.platform !== "linux").each([502, 503, 504, 429])(
	"a transient HTTP %i during pairing replays the proof without asking the helper again",
	async status => {
		let attempts = 0;
		let image = await poolImage({
			pair: () =>
				++attempts === 1
					? new Response(`${AZURE_TOKEN} ${DOCUMENT.signature}`, { status })
					: Response.json({ token: MACHINE_TOKEN }),
		});
		let result = await image.connect();
		expect(result.code, result.stderr).toBe(0);
		expect(result.stdout + result.stderr).not.toContain(AZURE_TOKEN);
		expect(result.stdout + result.stderr).not.toContain(DOCUMENT.signature);
		let posts = image.calls.filter(call => call.path === PAIR_PATH);
		expect(posts).toHaveLength(2);
		expect(posts[1]!.body).toBe(posts[0]!.body);
		expect(image.helperRequests.map(request => request.op)).toEqual([
			"identity-token",
			"public-key",
			"register-key",
		]);
	},
);

test.skipIf(process.platform !== "linux")(
	"a server redirect with a stalled body does not resend the pairing proof",
	async () => {
		let image = await poolImage({
			lifetimeMs: 2_000,
			pair: () =>
				new Response(
					new ReadableStream({
						start(controller) {
							controller.enqueue(new TextEncoder().encode(AZURE_TOKEN));
						},
					}),
					{ status: 307, headers: { Location: "/other" } },
				),
		});
		let result = await image.connect();
		expect(result.code).toBe(1);
		expect(result.stderr).toBe(
			"Chopin answered with a redirect. Set CHOPIN_URL to the server's final https:// address.\n",
		);
		expect(image.calls.map(call => call.path)).toEqual([VERSION_PATH, CHALLENGE_PATH, PAIR_PATH]);
		expect(image.helperRequests.map(request => request.op)).toEqual(["identity-token"]);
	},
);

test.skipIf(process.platform !== "linux").each(
	[
		["connection reset", 1, 14_000],
		["request timeout", 0, 40_000],
	] as const,
)(
	"pairing recovers from a %s with the same proof",
	async (_name, idleSeconds, connectTimeoutMs) => {
		let attempts = 0;
		let image = await poolImage({
			connectTimeoutMs,
			pair: (_call, setIdleTimeout) => {
				if (++attempts > 1) return Response.json({ token: MACHINE_TOKEN });
				setIdleTimeout(idleSeconds);
				return new Response(
					new ReadableStream({
						start(controller) {
							controller.enqueue(new TextEncoder().encode(`{"token":"${AZURE_TOKEN}`));
						},
					}),
				);
			},
		});
		let result = await image.connect();
		expect(result.code, result.stderr).toBe(0);
		let posts = image.calls.filter(call => call.path === PAIR_PATH);
		expect(posts).toHaveLength(2);
		expect(posts[1]!.body).toBe(posts[0]!.body);
		if (!idleSeconds) expect(posts[1]!.at - posts[0]!.at).toBeGreaterThanOrEqual(30_000);
		expect(image.helperRequests.filter(request => request.op === "identity-token")).toHaveLength(1);
		expect(result.stdout + result.stderr).not.toContain(AZURE_TOKEN);
	},
	45_000,
);

test.skipIf(process.platform !== "linux")(
	"a pairing conflict after a lost response stops the boot immediately without a machine token",
	async () => {
		let attempts = 0;
		let image = await poolImage({
			connectTimeoutMs: 14_000,
			pair: (_call, setIdleTimeout) => {
				if (++attempts > 1) return Response.json({ error: "attestation-in-use" }, { status: 409 });
				setIdleTimeout(1);
				return new Response(
					new ReadableStream({
						start(controller) {
							controller.enqueue(new TextEncoder().encode(`{"token":"${MACHINE_TOKEN}`));
						},
					}),
				);
			},
		});
		let result = await image.connect();
		expect(result.code, result.stderr).toBe(3);
		expect(result.stderr).toContain(
			"Chopin refused to pair this VM again, and the connector did not receive a machine token",
		);
		expect(result.stdout + result.stderr).not.toContain(MACHINE_TOKEN);
		await expect(image.stored()).rejects.toMatchObject({ code: "ENOENT" });
		let posts = image.calls.filter(call => call.path === PAIR_PATH);
		expect(posts).toHaveLength(2);
		expect(posts[1]!.body).toBe(posts[0]!.body);
		expect(image.helperRequests.map(request => request.op)).toEqual(["identity-token"]);
	},
	15_000,
);

test.skipIf(process.platform !== "linux")(
	"a pairing conflict after a gateway's error stops the boot for replacement without a second proof",
	async () => {
		let replies: Array<[number, unknown]> = [
			[502, ""],
			[503, ""],
			[504, ""],
			[503, "unavailable"],
			// Not the string Chopin sends: a list that would read as one of its codes as text.
			[503, ["attestation-clock"]],
		];
		for (let [status, said] of replies) {
			let attempts = 0;
			let image = await poolImage({
				connectTimeoutMs: 14_000,
				pair: () => {
					if (++attempts > 1) {
						return Response.json({ error: "attestation-in-use" }, { status: 409 });
					}
					// A gateway's own words, or a 503 that isn't one of Chopin's refusals before pairing.
					let headers = { "Retry-After": "1" };
					return said
						? Response.json({ error: said }, { status, headers })
						: new Response("upstream timed out", { status, headers });
				},
			});
			let result = await image.connect();
			expect(result.code, `${status} ${said}: ${result.stderr}`).toBe(3);
			expect(result.stderr).toContain(
				"Chopin refused to pair this VM again, and the connector did not receive a machine token",
			);
			let posts = image.calls.filter(call => call.path === PAIR_PATH);
			expect(posts).toHaveLength(2);
			expect(posts[1]!.body).toBe(posts[0]!.body);
			expect(image.helperRequests.map(request => request.op)).toEqual(["identity-token"]);
		}
	},
	60_000,
);

test.skipIf(process.platform !== "linux")(
	"an unpinned Azure issuer is named in fixed words, and no other reply text is shown",
	async () => {
		for (
			let [error, said] of [
				["attestation-issuer-unpinned", "rotate the server's IMDS certificate pins"],
				["attestation-invalid", "Check the scaler registration and VM identity settings"],
			] as const
		) {
			let image = await poolImage({
				pair: () => Response.json({ error, message: "<reply text>" }, { status: 403 }),
			});
			let result = await image.connect();
			expect(result.code).not.toBe(0);
			expect(result.stderr).toContain(said);
			expect(result.stdout + result.stderr).not.toContain("<reply text>");
		}
	},
	15_000,
);

test.skipIf(process.platform !== "linux")(
	"Chopin's own refusal before pairing doesn't count as a pairing it may have made",
	async () => {
		let attempts = 0;
		let image = await poolImage({
			connectTimeoutMs: 14_000,
			pair: () =>
				++attempts > 1
					? Response.json({ error: "attestation-in-use" }, { status: 409 })
					: Response.json({ error: "attestation-clock" }, {
						status: 503,
						headers: { "Retry-After": "1" },
					}),
		});
		let result = await image.connect();
		expect(result.code).not.toBe(0);
		expect(result.stderr).not.toContain("Chopin refused to pair this VM again");
		expect(image.helperRequests.map(request => request.op)).toEqual(["identity-token"]);
	},
	15_000,
);

test.skipIf(process.platform !== "linux")(
	"key registration replays the same proof on a clock or busy refusal before connecting",
	async () => {
		let refusals = ["attestation-clock", "attestation-busy"];
		let image = await poolImage({
			register: () => {
				let error = refusals.shift();
				return error
					? Response.json({ error }, { status: 503, headers: { "Retry-After": "1" } })
					: new Response(null, { status: 204 });
			},
		});
		let result = await image.connect();
		expect(result.code, result.stderr).toBe(0);
		let posts = image.calls.filter(call => call.path === KEY_PATH);
		expect(posts).toHaveLength(3);
		expect(posts[1]!.body).toBe(posts[0]!.body);
		expect(posts[2]!.body).toBe(posts[0]!.body);
		expect(posts[1]!.at - posts[0]!.at).toBeGreaterThanOrEqual(990);
		expect(posts[2]!.at - posts[1]!.at).toBeGreaterThanOrEqual(990);
		expect(image.calls.find(call => call.path === CONNECTION_PATH)!.at).toBeGreaterThan(
			posts[2]!.at,
		);
		expect(image.keyChallenges).toHaveLength(1);
		expect(image.helperRequests.map(request => request.op)).toEqual([
			"identity-token",
			"public-key",
			"register-key",
		]);
	},
	10_000,
);

test.skipIf(process.platform !== "linux")(
	"the next connect confirms the same key with a fresh challenge after registration goes unconfirmed",
	async () => {
		let alreadyBound = false;
		let image = await poolImage({
			register: () => {
				if (alreadyBound) return new Response(null, { status: 204 });
				alreadyBound = true;
				return Response.json({ message: `${AZURE_TOKEN} ${DOCUMENT.signature}` }, { status: 502 });
			},
		});
		let first = await image.connect();
		expect(first.code).toBe(1);
		expect(first.stderr).toContain("didn't confirm this VM's helper key");
		expect(first.stdout + first.stderr).not.toContain(AZURE_TOKEN);
		expect(first.stdout + first.stderr).not.toContain(DOCUMENT.signature);
		expect(await image.stored()).toContain('"helperKeyPending": true');
		expect(image.calls.map(call => call.path)).toEqual([
			VERSION_PATH,
			CHALLENGE_PATH,
			PAIR_PATH,
			KEY_CHALLENGE_PATH,
			KEY_PATH,
		]);
		image.calls.length = 0;
		let resumed = await image.connect();
		expect(resumed.code, resumed.stderr).toBe(0);
		expect(image.calls.map(call => call.path)).toEqual([
			KEY_CHALLENGE_PATH,
			KEY_PATH,
			"/api/connector/machine-store",
			CONNECTION_PATH,
		]);
		expect(image.calls[0]!.headers.get("authorization")).toBe(`Bearer ${MACHINE_TOKEN}`);
		expect(image.keyChallenges[1]).not.toEqual(image.keyChallenges[0]);
		expect(image.helperRequests.map(request => request.op)).toEqual([
			"identity-token",
			"public-key",
			"register-key",
			"public-key",
			"register-key",
		]);
		expect(await image.stored()).not.toContain("helperKeyPending");
		image.calls.length = 0;
		expect((await image.connect([], {}, { helper: "" })).code).toBe(0);
		expect(image.calls.map(call => call.path)).toEqual([
			"/api/connector/machine-store",
			CONNECTION_PATH,
		]);
	},
	10_000,
);

test.skipIf(process.platform !== "linux").each(
	[
		[409, "key-registration-refused"],
		[401, "machine-revoked"],
	] as const,
)("permanent helper-key refusal exits for replacement (HTTP %i)", async (status, error) => {
	let image = await poolImage({ register: () => Response.json({ error }, { status }) });
	let result = await image.connect();
	expect(result.code).toBe(3);
	expect(result.stderr).toBe(
		"this VM can't register its helper key any more; the scaler replaces it\n",
	);
	expect(image.calls.map(call => call.path)).toEqual([
		VERSION_PATH,
		CHALLENGE_PATH,
		PAIR_PATH,
		KEY_CHALLENGE_PATH,
		KEY_PATH,
	]);
});

test.skipIf(process.platform !== "linux").each(
	[
		["legacy reply omitting snapshotImages", { ...VERSION_ENVELOPE, version: null }],
		["snapshotImages false", { ...VERSION_ENVELOPE, snapshotImages: false }],
		[
			"snapshotImages off for Linux",
			{ ...VERSION_ENVELOPE, snapshotImages: true, snapshotImagesOs: ["windows"] },
		],
	] as const,
)(
	"a prepared image with an absent helper socket pairs and starts as a service when snapshot images are off (%s)",
	async (_label, versionReply) => {
		let home = await mkdtemp(join(tmpdir(), "chopin-off-mode-"));
		cleanup.push(() => rm(home, { recursive: true, force: true }));
		let missingHelper = join(home, "images.sock.stopped");
		let versionCalls = 0;
		let image = await poolImage({
			version: () => {
				versionCalls++;
				return Response.json(versionReply);
			},
		});
		await writeFile(
			join(home, "config.json"),
			JSON.stringify({
				connect: {
					server: image.url,
					command: [process.execPath, "--version"],
					planners: [],
					plannerCommand: [process.execPath, "--version"],
					pool: true,
					capabilities: ["image:v1"],
					env: {},
					image: {
						imageHelper: missingHelper,
						snapshotRoot: join(home, "missing-snapshot-root"),
						snapshotImageBytes: 64 * 1024 ** 3,
					},
					prepared: { version: VERSION, mxc: { version: "1.1.0", sha256: "" }, tools: [] },
				},
			}),
		);
		let runConnect = async (args: string[], env: Record<string, string>) => {
			let child = Bun.spawn(
				[process.execPath, "--no-env-file", CONNECTOR, "connect", ...args],
				{
					env: { ...process.env, CHOPIN_URL: image.url, CHOPIN_HOME: home, ...env },
					stdout: "pipe",
					stderr: "pipe",
					timeout: 7_000,
					killSignal: "SIGKILL",
				},
			);
			cleanup.push(() => child.kill("SIGKILL"));
			let stopped = false;
			image.onWait(() => {
				if (stopped) return;
				stopped = true;
				child.kill("SIGINT");
			});
			let [code, stdout, stderr] = await Promise.all([
				child.exited,
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
			]);
			return { code, stdout, stderr };
		};
		// First boot pairs with the pool key and connects cleanly despite the stopped helper socket.
		let first = await runConnect(
			["--capability", "size:8"],
			{ CHOPIN_POOL_KEY: `chopin_pk_${"K".repeat(43)}` },
		);
		expect(first.code, first.stderr).toBe(0);
		expect(first.stdout).toContain("✓ Connected.");
		expect(versionCalls).toBe(2);
		expect(image.calls.map(call => call.path)).toEqual([
			VERSION_PATH,
			VERSION_PATH,
			PAIR_PATH,
			"/api/connector/machine-store",
			CONNECTION_PATH,
		]);
		let machine = JSON.parse(await readFile(join(home, "machine.json"), "utf8"));
		expect(machine.servers[image.url].withoutHelper).toBe(true);
		expect(machine.servers[image.url].helperKeyPending).toBeUndefined();
		// Prepared image config keeps its saved imageHelper so the same image works in both modes.
		let config = JSON.parse(await readFile(join(home, "config.json"), "utf8"));
		expect(config.connect.image.imageHelper).toBe(missingHelper);
		// Subsequent --service start (running what --install-service saves) reads withoutHelper from
		// machine.json: needs no helper socket, does not fail on hostSnapshotPaths or pinOom, and makes
		// no /api/connector/version call.
		await writeFile(
			join(home, "config.json"),
			JSON.stringify({
				...config,
				service: {
					executable: process.execPath,
					directory: home,
					version: VERSION,
					installedAt: 1,
					settings: config.connect,
				},
			}),
		);
		image.calls.length = 0;
		versionCalls = 0;
		let serviceRun = await runConnect(["--service"], { CHOPIN_POOL_KEY: "" });
		expect(serviceRun.code, serviceRun.stderr).toBe(0);
		expect(serviceRun.stdout).toContain("✓ Connected.");
		expect(versionCalls).toBe(0);
		expect(image.calls.map(call => call.path)).toEqual([
			"/api/connector/machine-store",
			CONNECTION_PATH,
		]);
	},
);

test.skipIf(process.platform !== "linux").each(
	[
		["HTTP 503", () => new Response("unavailable", { status: 503 }), "HTTP 503"],
		["invalid JSON", () => new Response("{not-json", { status: 200 }), "invalid server version"],
		["non-version empty object", () => Response.json({}), "invalid server version"],
		["non-version object", () => Response.json({ ok: true }), "invalid server version"],
		[
			"inverted protocol range",
			() => Response.json({ protocol: { min: 8, max: 2 }, version: null }),
			"invalid server version",
		],
		[
			"non-string version",
			() => Response.json({ protocol: { min: 2, max: 8 }, version: 123 }),
			"invalid server version",
		],
		[
			"non-boolean snapshotImages",
			() => Response.json({ ...VERSION_ENVELOPE, snapshotImages: "on" }),
			"invalid snapshotImages flag",
		],
		[
			"invalid snapshotImagesOs with snapshotImages false",
			() => Response.json({ ...VERSION_ENVELOPE, snapshotImages: false, snapshotImagesOs: [42] }),
			"invalid snapshot OS list",
		],
		[
			"invalid snapshotImagesOs with snapshotImages true",
			() => Response.json({ ...VERSION_ENVELOPE, snapshotImages: true, snapshotImagesOs: [42] }),
			"invalid snapshot OS list",
		],
	] as const,
)(
	"an absent helper fails closed when Chopin's snapshot mode cannot be determined (%s)",
	async (_label, version, message) => {
		let image = await poolImage({ version });
		let result = await image.connect([], {}, { helper: `${image.socketPath}.missing` });
		expect(result.code).toBe(1);
		expect(result.stderr).toContain(message);
		expect(image.calls.map(call => call.path)).toEqual([VERSION_PATH]);
		expect(image.helperRequests).toEqual([]);
	},
);

test.skipIf(process.platform !== "linux")(
	"Chopin turning snapshot images on mid-connect after an off answer refuses pairing without calling an untrusted helper",
	async () => {
		let home = await mkdtemp(join(tmpdir(), "chopin-flip-"));
		cleanup.push(() => rm(home, { recursive: true, force: true }));
		let untrustedPath = join(home, "untrusted-helper.sock");
		// Start with a non-socket file at the helper path (fails trustHelper); even if an attacker
		// swaps in a listening Unix socket between the two /api/connector/version checks, connect
		// must never call it or pair.
		await writeFile(untrustedPath, "not a socket");
		let untrustedRequests = 0;
		let versionChecks = 0;
		let swappedListener: ReturnType<typeof createServer> | undefined;
		let image = await poolImage({
			version: () => {
				versionChecks++;
				if (versionChecks === 1) {
					// Swap the non-socket file for an attacker-controlled listening socket right as the
					// initial off answer returns, before pair() runs its own /api/connector/version check.
					void rm(untrustedPath, { force: true }).then(() => {
						swappedListener = createServer(socket => {
							untrustedRequests++;
							socket.end(helperReply({ op: "identity-token" }));
						});
						swappedListener.listen(untrustedPath);
					});
					return Response.json({ ...VERSION_ENVELOPE, snapshotImages: false });
				}
				return Response.json({
					...VERSION_ENVELOPE,
					snapshotImages: true,
					snapshotImagesOs: ["linux"],
				});
			},
		});
		let child = Bun.spawn(
			[
				process.execPath,
				"--no-env-file",
				CONNECTOR,
				"connect",
				"--attest",
				"https://management.azure.com/",
				"--capability",
				"size:8",
				"--image-helper",
				untrustedPath,
				"--pool-resource-id",
				RESOURCE_ID,
				"--",
				process.execPath,
				"--version",
			],
			{
				env: {
					...process.env,
					CHOPIN_URL: image.url,
					CHOPIN_HOME: home,
					CHOPIN_POOL_KEY: "",
				},
				stdout: "pipe",
				stderr: "pipe",
				timeout: 7_000,
				killSignal: "SIGKILL",
			},
		);
		cleanup.push(() => child.kill("SIGKILL"));
		let [code, _stdout, stderr] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);
		if (swappedListener) {
			await new Promise<void>(resolve => swappedListener!.close(() => resolve()));
		}
		expect(code).toBe(1);
		expect(stderr).toContain("isn't there, or isn't one only root could have placed");
		expect(versionChecks).toBe(2);
		expect(image.calls.map(call => call.path)).toEqual([VERSION_PATH, VERSION_PATH]);
		expect(untrustedRequests).toBe(0);
		expect(existsSync(join(home, "machine.json"))).toBe(false);
	},
);

test.skipIf(process.platform !== "linux")(
	"Chopin turning snapshot images on mid-connect also refuses operator-key pairing before spending the key",
	async () => {
		let home = await mkdtemp(join(tmpdir(), "chopin-flip-key-"));
		cleanup.push(() => rm(home, { recursive: true, force: true }));
		let missingHelper = join(home, "images.sock.missing");
		let versionChecks = 0;
		let image = await poolImage({
			version: () => {
				versionChecks++;
				return versionChecks === 1
					? Response.json({ ...VERSION_ENVELOPE, snapshotImages: false })
					: Response.json({
						...VERSION_ENVELOPE,
						snapshotImages: true,
						snapshotImagesOs: ["linux"],
					});
			},
		});
		let child = Bun.spawn(
			[
				process.execPath,
				"--no-env-file",
				CONNECTOR,
				"connect",
				"--capability",
				"size:8",
				"--image-helper",
				missingHelper,
				"--",
				process.execPath,
				"--version",
			],
			{
				env: {
					...process.env,
					CHOPIN_URL: image.url,
					CHOPIN_HOME: home,
					CHOPIN_POOL_KEY: `chopin_pk_${"K".repeat(43)}`,
				},
				stdout: "pipe",
				stderr: "pipe",
				timeout: 7_000,
				killSignal: "SIGKILL",
			},
		);
		cleanup.push(() => child.kill("SIGKILL"));
		let [code, _stdout, stderr] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);
		expect(code).toBe(1);
		expect(stderr).toContain("isn't there, or isn't one only root could have placed");
		expect(versionChecks).toBe(2);
		expect(image.calls.map(call => call.path)).toEqual([VERSION_PATH, VERSION_PATH]);
		expect(existsSync(join(home, "machine.json"))).toBe(false);
	},
);

test("snapshotPairingEnabled fails closed when /api/connector/version times out", async () => {
	let release: (() => void) | undefined;
	let stalled = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch() {
			return new Promise<Response>(resolve => {
				release = () => resolve(new Response("late"));
			});
		},
	});
	cleanup.push(() => {
		release?.();
		return stalled.stop(true);
	});
	await expect(
		snapshotPairingEnabled(`http://127.0.0.1:${stalled.port}`, new AbortController().signal, 50),
	).rejects.toMatchObject({ code: "pool-image-request-timed-out" });
});
