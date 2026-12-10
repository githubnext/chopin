import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { generateKeyPairSync } from "node:crypto";
import { loadAuth, poolSigningKey, relayServed } from "./config";

let saved = { ...process.env };

function base(extra: Record<string, string> = {}) {
	for (
		let key of [
			"AUTH_MODE",
			"DEMO_PERSONAS",
			"GITHUB_APP_WEBHOOK_SECRET",
			"GITHUB_TOOLS",
			"GIT_RELAY",
			"GIT_PROXY_PUSH",
			"GITHUB_APP_ID",
			"GITHUB_APP_PRIVATE_KEY",
			"POOL_COPIER_SCALE_SET",
		]
	) delete process.env[key];
	Object.assign(process.env, {
		GITHUB_APP_SLUG: "chopin-test",
		GITHUB_APP_CLIENT_ID: "client",
		GITHUB_APP_CLIENT_SECRET: "secret",
		APP_ORIGIN: "http://127.0.0.1:8787",
		SESSION_ENCRYPTION_KEY: "0".repeat(64),
		...extra,
	});
}

beforeEach(() => base());
afterEach(() => {
	process.env = { ...saved };
});

describe("DEMO_PERSONAS", () => {
	test("is off by default and when off", () => {
		expect(loadAuth(8787, "127.0.0.1").demoPersonas).toBeUndefined();
		base({ DEMO_PERSONAS: "off" });
		expect(loadAuth(8787, "127.0.0.1").demoPersonas).toBeUndefined();
	});

	test("on with local auth and loopback bind enables personas", () => {
		base({ AUTH_MODE: "local", DEMO_PERSONAS: "on" });
		expect(loadAuth(8787, "127.0.0.1").demoPersonas).toBe(true);
	});

	test("on without local auth refuses startup", () => {
		base({ DEMO_PERSONAS: "on" });
		expect(() => loadAuth(8787, "127.0.0.1")).toThrow("DEMO_PERSONAS=on requires AUTH_MODE=local");
	});

	test("on with a non-loopback bind refuses startup", () => {
		base({ AUTH_MODE: "local", DEMO_PERSONAS: "on" });
		expect(() => loadAuth(8787, "0.0.0.0")).toThrow("loopback");
	});

	test("other values refuse startup", () => {
		base({ AUTH_MODE: "local", DEMO_PERSONAS: "true" });
		expect(() => loadAuth(8787, "127.0.0.1")).toThrow("DEMO_PERSONAS must be on or off");
	});
});

describe("GITHUB_BEARER", () => {
	test("lets a GitHub bearer in by default, and refuses it at /mcp and the agent link when set to deny", () => {
		delete process.env.GITHUB_BEARER;
		expect(loadAuth(8787, "127.0.0.1").refuseGitHubBearer).toBeUndefined();
		base({ GITHUB_BEARER: "allow" });
		expect(loadAuth(8787, "127.0.0.1").refuseGitHubBearer).toBeUndefined();
		base({ GITHUB_BEARER: "deny" });
		expect(loadAuth(8787, "127.0.0.1").refuseGitHubBearer).toBe(true);
		base({ GITHUB_BEARER: "no" });
		expect(() => loadAuth(8787, "127.0.0.1")).toThrow("GITHUB_BEARER must be allow or deny");
	});

	test("refuses to start while a replaced setting is still given, so no deny becomes an allow unsaid", () => {
		for (let old of ["MCP_GITHUB_BEARER", "AGENT_GITHUB_BEARER"]) {
			for (let value of ["deny", "allow"]) {
				base({ [old]: value, GITHUB_BEARER: "allow" });
				expect(() => loadAuth(8787, "127.0.0.1"), `${old}=${value}`).toThrow(
					`${old} is replaced by GITHUB_BEARER, which decides for /mcp and the agent link together: set GITHUB_BEARER=deny or GITHUB_BEARER=allow, and remove ${old}`,
				);
				delete process.env[old];
			}
			// Empty is unset, as it always was.
			base({ [old]: "", GITHUB_BEARER: "deny" });
			expect(loadAuth(8787, "127.0.0.1").refuseGitHubBearer).toBe(true);
			delete process.env[old];
		}
	});
});

describe("GIT_RELAY", () => {
	test("is on by default, when on, and when empty, which counts as unset as for Chopin's other settings", () => {
		expect(loadAuth(8787, "127.0.0.1").gitRelayOff).toBeUndefined();
		base({ GIT_RELAY: "on" });
		expect(loadAuth(8787, "127.0.0.1").gitRelayOff).toBeUndefined();
		base({ GIT_RELAY: "" });
		expect(loadAuth(8787, "127.0.0.1").gitRelayOff).toBeUndefined();
	});

	test("off takes the relay back", () => {
		base({ GIT_RELAY: "off" });
		expect(loadAuth(8787, "127.0.0.1").gitRelayOff).toBe(true);
	});

	test("other values refuse startup", () => {
		base({ GIT_RELAY: "false" });
		expect(() => loadAuth(8787, "127.0.0.1")).toThrow("GIT_RELAY must be on or off");
	});
});

describe("GITHUB_TOOLS", () => {
	let key = () =>
		(require("node:crypto") as typeof import("node:crypto")).generateKeyPairSync("rsa", {
			modulusLength: 2048,
		})
			.privateKey.export({ type: "pkcs8", format: "pem" }) as string;

	test("is off by default and when off", () => {
		expect(loadAuth(8787, "127.0.0.1").githubTools).toBeUndefined();
		base({ GITHUB_TOOLS: "off" });
		expect(loadAuth(8787, "127.0.0.1").githubTools).toBeUndefined();
	});

	test("on with the App's key offers the pull request tools", () => {
		base({ GITHUB_TOOLS: "on", GITHUB_APP_ID: "12345", GITHUB_APP_PRIVATE_KEY: key() });
		expect(loadAuth(8787, "127.0.0.1").githubTools).toBe(true);
	});

	test("on without the App's key refuses startup and says what's missing", () => {
		base({ GITHUB_TOOLS: "on" });
		expect(() => loadAuth(8787, "127.0.0.1")).toThrow(
			"GITHUB_TOOLS=on needs GITHUB_APP_ID and the App's key (GITHUB_APP_KEY_VAULT_KEY, "
				+ "GITHUB_APP_PRIVATE_KEY_FILE or GITHUB_APP_PRIVATE_KEY): the pull request tools act as the "
				+ "App. Set them, or set GITHUB_TOOLS=off",
		);
	});

	test("other values refuse startup", () => {
		base({ GITHUB_TOOLS: "true" });
		expect(() => loadAuth(8787, "127.0.0.1")).toThrow("GITHUB_TOOLS must be on or off");
	});
});

describe("the GitHub App's own key", () => {
	let { generateKeyPairSync } = require("node:crypto") as typeof import("node:crypto");
	let pem = (type: "rsa" | "ec" = "rsa") =>
		(type === "rsa"
			? generateKeyPairSync("rsa", { modulusLength: 2048 })
			: generateKeyPairSync("ec", { namedCurve: "P-256" })).privateKey
			.export({ type: "pkcs8", format: "pem" }) as string;
	let clear = () => {
		for (
			let key of [
				"GITHUB_APP_ID",
				"GITHUB_APP_KEY_VAULT_KEY",
				"GITHUB_APP_PRIVATE_KEY",
				"GITHUB_APP_PRIVATE_KEY_FILE",
			]
		) {
			delete process.env[key];
		}
	};

	test("is optional", () => {
		clear();
		expect(loadAuth(8787, "127.0.0.1").app).toBeUndefined();
	});

	test("is a Key Vault key the server never reads, named by its identifier", () => {
		clear();
		base({
			GITHUB_APP_ID: "12345",
			GITHUB_APP_KEY_VAULT_KEY:
				"https://chopin-prod.vault.azure.net/keys/github-app/0123456789abcdef0123456789abcdef/",
		});
		let app = loadAuth(8787, "127.0.0.1").app!;
		expect(app.id).toBe("12345");
		expect(app.key.where).toBe("key-vault");
		clear();
	});

	test("is read inline, with escaped newlines, or from a file", async () => {
		clear();
		let key = pem();
		base({ GITHUB_APP_ID: "12345", GITHUB_APP_PRIVATE_KEY: key.replaceAll("\n", "\\n") });
		let inline = loadAuth(8787, "127.0.0.1").app!;
		expect(inline.id).toBe("12345");
		expect(inline.key.where).toBe("file");
		clear();
		let file = `${require("node:os").tmpdir()}/chopin-app-key-${crypto.randomUUID()}.pem`;
		await Bun.write(file, key);
		try {
			base({ GITHUB_APP_ID: "12345", GITHUB_APP_PRIVATE_KEY_FILE: file });
			expect(loadAuth(8787, "127.0.0.1").app!.id).toBe("12345");
		} finally {
			require("node:fs").rmSync(file, { force: true });
		}
	});

	test("refuses startup when half set, ambiguous, unreadable or not an RSA key, never echoing it", () => {
		let key = pem();
		for (
			let [extra, message] of ([
				[{ GITHUB_APP_ID: "12345" }, "needs GITHUB_APP_KEY_VAULT_KEY, GITHUB_APP_PRIVATE_KEY or"],
				[{ GITHUB_APP_PRIVATE_KEY: key }, "GITHUB_APP_ID must be"],
				[{ GITHUB_APP_ID: "app", GITHUB_APP_PRIVATE_KEY: key }, "GITHUB_APP_ID must be"],
				[
					{ GITHUB_APP_ID: "1", GITHUB_APP_PRIVATE_KEY: key, GITHUB_APP_PRIVATE_KEY_FILE: "/x" },
					"only one of",
				],
				[
					{
						GITHUB_APP_ID: "1",
						GITHUB_APP_PRIVATE_KEY: key,
						GITHUB_APP_KEY_VAULT_KEY: "https://chopin.vault.azure.net/keys/github-app",
					},
					"only one of",
				],
				[
					{ GITHUB_APP_ID: "1", GITHUB_APP_KEY_VAULT_KEY: "https://example.com/keys/github-app" },
					"must be a Key Vault key identifier",
				],
				[
					{ GITHUB_APP_ID: "1", GITHUB_APP_PRIVATE_KEY_FILE: "/nonexistent/key.pem" },
					"can't be read",
				],
				[{ GITHUB_APP_ID: "1", GITHUB_APP_PRIVATE_KEY: "not a key" }, "must be a PEM"],
				[{ GITHUB_APP_ID: "1", GITHUB_APP_PRIVATE_KEY: pem("ec") }, "must be an RSA key"],
			] as [Record<string, string>, string][])
		) {
			clear();
			base(extra);
			let thrown = (() => {
				try {
					loadAuth(8787, "127.0.0.1");
				} catch (error) {
					return (error as Error).message;
				}
			})();
			expect(thrown).toContain(message);
			expect(thrown).not.toContain("PRIVATE KEY-----");
			expect(thrown).not.toContain("/nonexistent");
		}
	});
});

/** Takes CREDENTIAL_KEY_VAULT_KEY and CREDENTIAL_SEAL out of the environment. */
function clearCredentialVault() {
	delete process.env.CREDENTIAL_KEY_VAULT_KEY;
	delete process.env.CREDENTIAL_SEAL;
}

describe("CREDENTIAL_KEY_VAULT_KEY and CREDENTIAL_SEAL", () => {
	const KEY = "https://chopin-prod.vault.azure.net/keys/credentials";
	let clear = clearCredentialVault;

	test("are optional: without them no credential is sealed under Key Vault", () => {
		clear();
		base();
		expect(loadAuth(8787, "127.0.0.1").credentialVault).toBeUndefined();
		clear();
	});

	test("name the key, and seal new credentials under it only once CREDENTIAL_SEAL=key-vault", () => {
		clear();
		base({ CREDENTIAL_KEY_VAULT_KEY: KEY });
		expect(loadAuth(8787, "127.0.0.1").credentialVault?.seal).toBe("local");
		base({ CREDENTIAL_KEY_VAULT_KEY: KEY, CREDENTIAL_SEAL: "key-vault" });
		expect(loadAuth(8787, "127.0.0.1").credentialVault?.seal).toBe("key-vault");
		clear();
	});

	test("refuse what can't work, naming the setting to change", () => {
		for (
			let [values, message] of [
				[{ CREDENTIAL_SEAL: "vault" }, "CREDENTIAL_SEAL must be local or key-vault"],
				[
					{ CREDENTIAL_SEAL: "key-vault" },
					"CREDENTIAL_SEAL=key-vault needs CREDENTIAL_KEY_VAULT_KEY, the Key Vault key to seal stored credentials under. Set it, or set CREDENTIAL_SEAL=local",
				],
				[
					{ CREDENTIAL_KEY_VAULT_KEY: "https://example.com/keys/credentials" },
					"CREDENTIAL_KEY_VAULT_KEY must be a Key Vault key identifier without a version, such as https://VAULT.vault.azure.net/keys/NAME",
				],
				// A version would pin every new seal to itself, so a new version would rotate nothing.
				[
					{ CREDENTIAL_KEY_VAULT_KEY: `${KEY}/${"a".repeat(32)}` },
					"CREDENTIAL_KEY_VAULT_KEY names a version of its key: drop the /VERSION part, as in https://VAULT.vault.azure.net/keys/NAME. Chopin seals under the key's newest version, so creating a new version rotates it.",
				],
			] as [Record<string, string>, string][]
		) {
			clear();
			base(values);
			expect(() => loadAuth(8787, "127.0.0.1")).toThrow(message);
		}
		clear();
	});
});

describe("pool machines' Azure attestation", () => {
	const TENANT = "11111111-2222-3333-4444-555555555555";
	const RG = "/subscriptions/sub-1/resourceGroups/Pool-RG";

	const OID = "aaaaaaaa-0000-0000-0000-000000000001";
	const IDENTITY = `${RG}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/Pool-VM`;
	// An Azure pool says whether its Planners save; these run one without saving.
	beforeEach(() => {
		process.env.SNAPSHOT_IMAGES = "off";
	});

	test("refuses to start an Azure pool that doesn't say whether its Planners save, and warns once of one that runs without saving", () => {
		let attested = {
			CHOPIN_POOL_ATTESTATION_TENANT: TENANT,
			CHOPIN_POOL_ATTESTATION_AUDIENCE: "https://management.azure.com/",
			CHOPIN_POOL_ATTESTATION_RESOURCES: RG,
			CHOPIN_POOL_ATTESTATION_PRINCIPALS: OID,
			CHOPIN_POOL_ATTESTATION_IDENTITIES: IDENTITY,
		};
		for (let setting of [undefined, "", "true"]) {
			base(attested);
			if (setting === undefined) delete process.env.SNAPSHOT_IMAGES;
			else process.env.SNAPSHOT_IMAGES = setting;
			expect(() => loadAuth(8787, "127.0.0.1"), String(setting)).toThrow(
				"set SNAPSHOT_IMAGES=on so their Planners save their files where another VM can pick them "
					+ "up, or set SNAPSHOT_IMAGES=off to run them without saving. See "
					+ "docs/self-hosting.md#azure-pool-saving",
			);
		}
		let warn = spyOn(console, "warn").mockImplementation(() => {});
		try {
			base({ ...attested, SNAPSHOT_IMAGES: "off" });
			expect(loadAuth(8787, "127.0.0.1").snapshotImages).toBeUndefined();
			expect(warn.mock.calls).toEqual([[
				"chopin: saving is off (SNAPSHOT_IMAGES=off): a Planner's unsaved files are lost if its "
				+ "pool VM stops, and a VM whose Planner holds unsaved files is never released",
			]]);
			// Without an Azure pool, unset is off, as it always was, and says nothing.
			warn.mockClear();
			base(Object.fromEntries(Object.keys(attested).map(key => [key, ""])));
			delete process.env.SNAPSHOT_IMAGES;
			expect(loadAuth(8787, "127.0.0.1").snapshotImages).toBeUndefined();
			expect(warn).not.toHaveBeenCalled();
		} finally {
			warn.mockRestore();
		}
	});

	test("is off unless its tenant, audience, resources, principals and identities are all set, and then lower-cases them", () => {
		expect(loadAuth(8787, "127.0.0.1").poolAttestation).toBeUndefined();
		base({
			CHOPIN_POOL_ATTESTATION_TENANT: TENANT.toUpperCase(),
			CHOPIN_POOL_ATTESTATION_AUDIENCE: "https://management.azure.com/",
			CHOPIN_POOL_ATTESTATION_RESOURCES:
				`${RG}, ${RG}/providers/Microsoft.Compute/virtualMachineScaleSets/pool`,
			CHOPIN_POOL_ATTESTATION_PRINCIPALS: OID.toUpperCase(),
			CHOPIN_POOL_ATTESTATION_IDENTITIES: IDENTITY,
		});
		expect(loadAuth(8787, "127.0.0.1").poolAttestation).toEqual({
			tenant: TENANT,
			audience: "https://management.azure.com/",
			resources: [
				RG.toLowerCase(),
				`${RG}/providers/Microsoft.Compute/virtualMachineScaleSets/pool`.toLowerCase(),
			],
			principals: new Set([OID]),
			identities: new Set([IDENTITY.toLowerCase()]),
		});
	});

	test("the Windows pairing class accepts only allowed Flexible scale-set IDs", () => {
		let windows = `${RG}/providers/Microsoft.Compute/virtualMachineScaleSets/windows`;
		base({
			CHOPIN_POOL_ATTESTATION_TENANT: TENANT,
			CHOPIN_POOL_ATTESTATION_AUDIENCE: "https://management.azure.com/",
			CHOPIN_POOL_ATTESTATION_RESOURCES: RG,
			CHOPIN_POOL_ATTESTATION_PRINCIPALS: OID,
			CHOPIN_POOL_ATTESTATION_IDENTITIES: IDENTITY,
			CHOPIN_POOL_ATTESTATION_WINDOWS_RESOURCES: windows,
		});
		expect(loadAuth(8787, "127.0.0.1").poolAttestation?.windowsResources).toEqual([
			windows.toLowerCase(),
		]);
		let stray = windows.toLowerCase().replace("pool-rg", "other-rg");
		process.env.CHOPIN_POOL_ATTESTATION_WINDOWS_RESOURCES = stray;
		expect(() => loadAuth(8787, "127.0.0.1")).toThrow(stray);
		process.env.CHOPIN_POOL_ATTESTATION_WINDOWS_RESOURCES = RG;
		expect(() => loadAuth(8787, "127.0.0.1")).toThrow("isn't a Windows Flexible scale set");
	});

	test("the copier set is a Flexible scale set whose machines may pair, and needs pairing by identity", () => {
		let copiers = `${RG}/providers/Microsoft.Compute/virtualMachineScaleSets/copiers`;
		let attested = {
			CHOPIN_POOL_ATTESTATION_TENANT: TENANT,
			CHOPIN_POOL_ATTESTATION_AUDIENCE: "https://management.azure.com/",
			CHOPIN_POOL_ATTESTATION_RESOURCES: RG,
			CHOPIN_POOL_ATTESTATION_PRINCIPALS: OID,
			CHOPIN_POOL_ATTESTATION_IDENTITIES: IDENTITY,
		};
		base({ ...attested, POOL_COPIER_SCALE_SET: copiers });
		expect(loadAuth(8787, "127.0.0.1").poolAttestation?.copierSet).toBe(copiers.toLowerCase());
		// Unset: no copiers.
		base(attested);
		expect(loadAuth(8787, "127.0.0.1").poolAttestation?.copierSet).toBeUndefined();
		// Not a scale set, or one whose machines can't pair, or no pairing by identity at all.
		for (
			let [setting, said] of [
				[RG, "POOL_COPIER_SCALE_SET must be a Flexible scale set's resource ID"],
				[copiers.replace("Pool-RG", "Other-RG"), "isn't under CHOPIN_POOL_ATTESTATION_RESOURCES"],
			]
		) {
			base({ ...attested, POOL_COPIER_SCALE_SET: setting! });
			expect(() => loadAuth(8787, "127.0.0.1")).toThrow(said!);
		}
		base({
			...Object.fromEntries(Object.keys(attested).map(key => [key, ""])),
			POOL_COPIER_SCALE_SET: copiers,
		});
		expect(() => loadAuth(8787, "127.0.0.1")).toThrow(
			"POOL_COPIER_SCALE_SET needs CHOPIN_POOL_ATTESTATION_*",
		);
	});

	test("refuses a partial or malformed setting rather than run without it", () => {
		let full = {
			CHOPIN_POOL_ATTESTATION_TENANT: TENANT,
			CHOPIN_POOL_ATTESTATION_AUDIENCE: "https://management.azure.com/",
			CHOPIN_POOL_ATTESTATION_RESOURCES: RG,
			CHOPIN_POOL_ATTESTATION_PRINCIPALS: OID,
			CHOPIN_POOL_ATTESTATION_IDENTITIES: IDENTITY,
		};
		// Any of the five alone, or with one missing: an identity Chopin can't name takes any
		// identity of the tenant, which every machine in it can get a token of.
		let unset = Object.fromEntries(Object.keys(full).map(name => [name, ""]));
		for (let name of Object.keys(full) as Array<keyof typeof full>) {
			base({ ...unset, [name]: full[name] });
			expect(() => loadAuth(8787, "127.0.0.1"), name).toThrow("together");
			base({ ...full, [name]: "" });
			expect(() => loadAuth(8787, "127.0.0.1"), name).toThrow("together");
		}
		base({ ...full, CHOPIN_POOL_ATTESTATION_TENANT: "contoso" });
		expect(() => loadAuth(8787, "127.0.0.1")).toThrow("tenant ID");
		base({
			...full,
			CHOPIN_POOL_ATTESTATION_RESOURCES: `${RG}/providers/Microsoft.Compute/virtualMachines/a`,
		});
		expect(() => loadAuth(8787, "127.0.0.1")).toThrow("resource-group or scale set IDs");
		base({ ...full, CHOPIN_POOL_ATTESTATION_PRINCIPALS: "someone" });
		expect(() => loadAuth(8787, "127.0.0.1")).toThrow("object IDs");
		base({
			...full,
			CHOPIN_POOL_ATTESTATION_IDENTITIES: `${RG}/providers/Microsoft.Compute/virtualMachines/a`,
		});
		expect(() => loadAuth(8787, "127.0.0.1")).toThrow("user-assigned managed identities");
	});
});

test("snapshot image pairing is opt-in and requires an Azure config and a private Ed25519 key", () => {
	base({ SNAPSHOT_IMAGES: "off", POOL_SIGNING_KEY: "invalid" });
	expect(loadAuth(8787, "127.0.0.1").snapshotImages).toBeUndefined();
	base({ SNAPSHOT_IMAGES: "on" });
	expect(() => loadAuth(8787, "127.0.0.1")).toThrow("requires Azure pool attestation");
	let resource = "/subscriptions/99999999-2222-3333-4444-555555555555/resourcegroups/pool";
	base({
		CHOPIN_POOL_ATTESTATION_TENANT: "11111111-2222-3333-4444-555555555555",
		CHOPIN_POOL_ATTESTATION_AUDIENCE: "https://management.azure.com/",
		CHOPIN_POOL_ATTESTATION_RESOURCES: resource,
		CHOPIN_POOL_ATTESTATION_PRINCIPALS: "aaaaaaaa-0000-0000-0000-000000000001",
		CHOPIN_POOL_ATTESTATION_IDENTITIES:
			`${resource}/providers/microsoft.managedidentity/userassignedidentities/pool`,
	});
	process.env.CHOPIN_OPERATORS = "";
	expect(() => loadAuth(8787, "127.0.0.1")).toThrow("requires CHOPIN_OPERATORS");
	process.env.CHOPIN_OPERATORS = "operator";
	process.env.POOL_SIGNING_KEY =
		"-----BEGIN PRIVATE KEY-----\nnot-a-key\n-----END PRIVATE KEY-----";
	expect(() => loadAuth(8787, "127.0.0.1")).toThrow(
		/^POOL_SIGNING_KEY must be an Ed25519 PKCS#8 PEM$/,
	);
	let keys = generateKeyPairSync("ed25519");
	process.env.POOL_SIGNING_KEY = keys.privateKey.export({ format: "pem", type: "pkcs8" });
	let note = spyOn(console, "info").mockImplementation(() => {});
	try {
		process.env.CHOPIN_POOL_ATTESTATION_WINDOWS_RESOURCES = "";
		expect(loadAuth(8787, "127.0.0.1").snapshotImages?.signing.publicKey).toBe(
			keys.publicKey.export({ format: "jwk" }).x,
		);
		expect(note).toHaveBeenCalledWith(
			expect.stringContaining("CHOPIN_POOL_ATTESTATION_WINDOWS_RESOURCES"),
		);
	} finally {
		note.mockRestore();
	}
	process.env.PATH = "";
	expect(() => loadAuth(8787, "127.0.0.1")).toThrow("requires openssl");
});

describe("the pool signing key", () => {
	function ed25519() {
		let keys = generateKeyPairSync("ed25519");
		return {
			pem: keys.privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
			publicKey: keys.publicKey.export({ format: "jwk" }).x,
		};
	}

	test("comes from exactly one of POOL_SIGNING_KEY and POOL_SIGNING_KEY_FILE, never echoed in a refusal", async () => {
		let dir = `${require("node:os").tmpdir()}/chopin-pool-key-${crypto.randomUUID()}`;
		require("node:fs").mkdirSync(dir, { mode: 0o700 });
		try {
			let inlineKey = ed25519();
			let fileKey = ed25519();
			let rsa = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({
				format: "pem",
				type: "pkcs8",
			}).toString();
			let files = {
				valid: `${dir}/valid.pem`,
				missing: `${dir}/missing.pem`,
				text: `${dir}/text.pem`,
				rsa: `${dir}/rsa.pem`,
				folder: `${dir}/folder`,
			};
			await Bun.write(files.valid, fileKey.pem);
			await Bun.write(files.text, "not a key\n");
			await Bun.write(files.rsa, rsa);
			require("node:fs").mkdirSync(files.folder);
			let inlines: Record<string, string | undefined> = {
				unset: undefined,
				valid: inlineKey.pem,
				text: "not a key",
				rsa,
			};
			let paths: Record<string, string | undefined> = { unset: undefined, ...files };
			let secrets = [inlineKey.pem, fileKey.pem, rsa].map(pem => pem.split("\n")[1]!);
			for (let [inlineCase, inline] of Object.entries(inlines)) {
				for (let [fileCase, file] of Object.entries(paths)) {
					let env = { POOL_SIGNING_KEY: inline, POOL_SIGNING_KEY_FILE: file };
					let label = `inline ${inlineCase}, file ${fileCase}`;
					let expected: string | undefined;
					if (inline && file) {
						expected = "Set only one of POOL_SIGNING_KEY and POOL_SIGNING_KEY_FILE";
					} else if (!inline && !file) {
						expected = "set POOL_SIGNING_KEY_FILE to the path of its PEM file";
					} else if (fileCase === "missing") {
						expected = "POOL_SIGNING_KEY_FILE can't be read: no file at that path";
					} else if (fileCase === "folder") {
						expected = "POOL_SIGNING_KEY_FILE can't be read: the path is a folder";
					} else if (fileCase === "text" || fileCase === "rsa") {
						expected = "POOL_SIGNING_KEY_FILE must be an Ed25519 PKCS#8 PEM";
					} else if (inlineCase === "text" || inlineCase === "rsa") {
						expected = "POOL_SIGNING_KEY must be an Ed25519 PKCS#8 PEM";
					}
					let thrown: string | undefined;
					let publicKey: string | undefined;
					try {
						publicKey = poolSigningKey(env).publicKey;
					} catch (error) {
						thrown = (error as Error).message;
					}
					if (!expected) {
						expect(thrown, label).toBeUndefined();
						expect(publicKey, label).toBe(inline ? inlineKey.publicKey : fileKey.publicKey);
						continue;
					}
					expect(thrown, label).toContain(expected);
					expect(thrown, label).not.toContain("PRIVATE KEY-----");
					expect(thrown, label).not.toContain(dir);
					for (let secret of secrets) expect(thrown, label).not.toContain(secret);
				}
			}
		} finally {
			require("node:fs").rmSync(dir, { force: true, recursive: true });
		}
	});

	test("is read from the file when image pairing is on, and not at all when it is off", async () => {
		let file = `${require("node:os").tmpdir()}/chopin-pool-key-${crypto.randomUUID()}.pem`;
		let key = ed25519();
		await Bun.write(file, key.pem);
		let resource = "/subscriptions/99999999-2222-3333-4444-555555555555/resourcegroups/pool";
		let pairing = {
			CHOPIN_POOL_ATTESTATION_TENANT: "11111111-2222-3333-4444-555555555555",
			CHOPIN_POOL_ATTESTATION_AUDIENCE: "https://management.azure.com/",
			CHOPIN_POOL_ATTESTATION_RESOURCES: resource,
			CHOPIN_POOL_ATTESTATION_PRINCIPALS: "aaaaaaaa-0000-0000-0000-000000000001",
			CHOPIN_POOL_ATTESTATION_IDENTITIES:
				`${resource}/providers/microsoft.managedidentity/userassignedidentities/pool`,
			CHOPIN_POOL_ATTESTATION_WINDOWS_RESOURCES: "",
			CHOPIN_OPERATORS: "operator",
		};
		let note = spyOn(console, "info").mockImplementation(() => {});
		try {
			base({ ...pairing, SNAPSHOT_IMAGES: "on", POOL_SIGNING_KEY_FILE: file });
			delete process.env.POOL_SIGNING_KEY;
			expect(loadAuth(8787, "127.0.0.1").snapshotImages?.signing.publicKey).toBe(key.publicKey);
			base({ SNAPSHOT_IMAGES: "off", POOL_SIGNING_KEY_FILE: `${file}.missing` });
			expect(loadAuth(8787, "127.0.0.1").snapshotImages).toBeUndefined();
		} finally {
			note.mockRestore();
			require("node:fs").rmSync(file, { force: true });
		}
	});
});

describe("GIT_PROXY_SECRET", () => {
	test("turns the git proxy's routes on when set, and must be a secret of its own", () => {
		delete process.env.GIT_PROXY_SECRET;
		expect(loadAuth(8787, "127.0.0.1").gitProxy).toBeUndefined();
		base({ GIT_PROXY_SECRET: "" });
		expect(loadAuth(8787, "127.0.0.1").gitProxy).toBeUndefined();
		base({ GIT_PROXY_SECRET: "a".repeat(40) });
		expect(loadAuth(8787, "127.0.0.1").gitProxy).toEqual({ secret: "a".repeat(40) });
		base({ GIT_PROXY_SECRET: "short" });
		expect(() => loadAuth(8787, "127.0.0.1")).toThrow("at least 32 characters");
		base({ GIT_PROXY_SECRET: "0".repeat(64) });
		expect(() => loadAuth(8787, "127.0.0.1")).toThrow("must not be SESSION_ENCRYPTION_KEY");
	});

	test("refuses to start while GIT_PROXY is still given, so a staged secret doesn't turn the proxy on unsaid", () => {
		for (let [flag, secret] of [["off", "a".repeat(40)], ["on", "a".repeat(40)], ["off", ""]]) {
			base({ GIT_PROXY: flag!, GIT_PROXY_SECRET: secret! });
			expect(() => loadAuth(8787, "127.0.0.1"), `GIT_PROXY=${flag}`).toThrow(
				"GIT_PROXY is removed: GIT_PROXY_SECRET alone turns the git proxy on. Remove GIT_PROXY, and unset GIT_PROXY_SECRET to keep the proxy off",
			);
			delete process.env.GIT_PROXY;
		}
		// Empty is unset, as it always was.
		base({ GIT_PROXY: "", GIT_PROXY_SECRET: "a".repeat(40) });
		expect(loadAuth(8787, "127.0.0.1").gitProxy).toEqual({ secret: "a".repeat(40) });
	});

	test("is listed in .env.example", () => {
		let example = readFileSync(new URL("../../../../.env.example", import.meta.url), "utf8");
		expect(/^#?GIT_PROXY_SECRET=/m.test(example)).toBe(true);
	});
});

describe("GIT_PROXY_PUSH", () => {
	let key = () =>
		(require("node:crypto") as typeof import("node:crypto")).generateKeyPairSync("rsa", {
			modulusLength: 2048,
		})
			.privateKey.export({ type: "pkcs8", format: "pem" }) as string;

	test("is off by default, when empty, and when off", () => {
		expect(loadAuth(8787, "127.0.0.1").gitProxyPush).toBeUndefined();
		base({ GIT_PROXY_PUSH: "" });
		expect(loadAuth(8787, "127.0.0.1").gitProxyPush).toBeUndefined();
		base({ GIT_PROXY_PUSH: "off" });
		expect(loadAuth(8787, "127.0.0.1").gitProxyPush).toBeUndefined();
	});

	test("on with GIT_PROXY_SECRET and the App's key enables proxy pushes", () => {
		base({
			GIT_PROXY_SECRET: "a".repeat(40),
			GIT_PROXY_PUSH: "on",
			GITHUB_APP_ID: "12345",
			GITHUB_APP_PRIVATE_KEY: key(),
		});
		let auth = loadAuth(8787, "127.0.0.1");
		expect(auth.gitProxy).toEqual({ secret: "a".repeat(40) });
		expect(auth.gitProxyPush).toBe(true);
	});

	test("on without GIT_PROXY_SECRET or the App's key refuses startup naming what's missing", () => {
		delete process.env.GIT_PROXY_SECRET;
		base({ GIT_PROXY_PUSH: "on", GITHUB_APP_ID: "12345", GITHUB_APP_PRIVATE_KEY: key() });
		expect(() => loadAuth(8787, "127.0.0.1")).toThrow("GIT_PROXY_PUSH=on needs GIT_PROXY_SECRET");

		base({ GIT_PROXY_SECRET: "a".repeat(40), GIT_PROXY_PUSH: "on" });
		expect(() => loadAuth(8787, "127.0.0.1")).toThrow(
			"GIT_PROXY_PUSH=on needs GITHUB_APP_ID and the App's key",
		);

		delete process.env.GIT_PROXY_SECRET;
		base({ GIT_PROXY_PUSH: "on" });
		expect(() => loadAuth(8787, "127.0.0.1")).toThrow(
			"GIT_PROXY_PUSH=on needs GIT_PROXY_SECRET and GITHUB_APP_ID and the App's key",
		);
	});

	test("other values refuse startup", () => {
		base({ GIT_PROXY_PUSH: "true" });
		expect(() => loadAuth(8787, "127.0.0.1")).toThrow("GIT_PROXY_PUSH must be on or off");
	});

	test("is listed in .env.example", () => {
		let example = readFileSync(new URL("../../../../.env.example", import.meta.url), "utf8");
		expect(/^#?GIT_PROXY_PUSH=/m.test(example)).toBe(true);
	});
});

describe("GITHUB_APP_WORKFLOW_REPOSITORIES", () => {
	test("allows no repository's workflow edits when unset or blank", () => {
		delete process.env.GITHUB_APP_WORKFLOW_REPOSITORIES;
		expect(loadAuth(8787, "127.0.0.1").workflowRepositories).toBeUndefined();
		base({ GITHUB_APP_WORKFLOW_REPOSITORIES: " \t" });
		expect(loadAuth(8787, "127.0.0.1").workflowRepositories).toBeUndefined();
	});

	test("lists the repositories it names, lower-cased, an Enterprise Managed User's own included", () => {
		base({
			GITHUB_APP_WORKFLOW_REPOSITORIES:
				"Octo-Org/Score, octo-org/ci.tools,mona/dot_files, Alice_Corp/score",
		});
		expect(loadAuth(8787, "127.0.0.1").workflowRepositories).toEqual(
			new Set(["octo-org/score", "octo-org/ci.tools", "mona/dot_files", "alice_corp/score"]),
		);
	});

	test("is listed in .env.example with the App's other settings", () => {
		let example = readFileSync(new URL("../../../../.env.example", import.meta.url), "utf8");
		let source = readFileSync(new URL("./config.ts", import.meta.url), "utf8");
		let read = [...new Set(source.match(/\bGITHUB_APP_[A-Z_]+\b/g))];
		expect(read).toContain("GITHUB_APP_WORKFLOW_REPOSITORIES");
		for (let setting of read) {
			expect({ setting, listed: new RegExp(`^#?${setting}=`, "m").test(example) }).toEqual({
				setting,
				listed: true,
			});
		}
	});

	test("refuses startup for anything but owner/repository entries", () => {
		for (
			let value of [
				"octo-org",
				"octo-org/score/extra",
				"octo-org/",
				"/score",
				"-org/score",
				"o/..",
				"o/s,",
			]
		) {
			base({ GITHUB_APP_WORKFLOW_REPOSITORIES: value });
			expect(() => loadAuth(8787, "127.0.0.1")).toThrow(
				"GITHUB_APP_WORKFLOW_REPOSITORIES must be a comma-separated list of owner/repository entries",
			);
		}
	});
});

describe("GITHUB_APP_WEBHOOK_SECRET", () => {
	test("turns the App's webhook on with its secret, and is off when unset or empty", () => {
		expect(loadAuth(8787, "127.0.0.1").webhookSecret).toBeUndefined();
		base({ GITHUB_APP_WEBHOOK_SECRET: "" });
		expect(loadAuth(8787, "127.0.0.1").webhookSecret).toBeUndefined();
		let secret = "0123456789abcdef0123456789abcdef";
		base({ GITHUB_APP_WEBHOOK_SECRET: secret });
		expect(loadAuth(8787, "127.0.0.1").webhookSecret).toBe(secret);
	});

	test("refuses startup with a short secret, or one with spaces or control characters", () => {
		for (
			let secret of [
				"s3cret",
				"0123456789abcdef0123456789abcde",
				" ".repeat(40),
				"0123456789abcdef 0123456789abcdef",
				"0123456789abcdef0123456789abcdef\n",
			]
		) {
			base({ GITHUB_APP_WEBHOOK_SECRET: secret });
			let error = (() => {
				try {
					loadAuth(8787, "127.0.0.1");
				} catch (err) {
					return err as Error;
				}
			})();
			expect(error?.message).toContain("openssl rand -hex 32");
			if (secret.trim()) expect(error?.message).not.toContain(secret.trim());
		}
	});

	test("refuses startup with local sign-in, which GitHub can't deliver to", () => {
		base({ AUTH_MODE: "local", GITHUB_APP_WEBHOOK_SECRET: "0123456789abcdef0123456789abcdef" });
		expect(() => loadAuth(8787, "127.0.0.1")).toThrow(
			"GITHUB_APP_WEBHOOK_SECRET needs AUTH_MODE=hosted",
		);
	});
});

test("the relay is served only to machines that hold their own GitHub authorization, and not with GIT_RELAY=off", () => {
	expect(relayServed({}, true)).toBe(true);
	expect(relayServed({}, false)).toBe(false);
	expect(relayServed({ gitRelayOff: true }, true)).toBe(false);
	expect(relayServed({ gitRelayOff: true }, false)).toBe(false);
});
