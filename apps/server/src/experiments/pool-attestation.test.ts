import { describe, expect, it } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";

import { AttestationRefused, attestedMachine, TenantKeys } from "./pool-attestation";

import type { KeyObject } from "node:crypto";
import type { PoolAttestationConfig } from "./pool-attestation";

const TENANT = "11111111-2222-3333-4444-555555555555";
const AUDIENCE = "api://chopin-pool";
const NOW = Date.parse("2026-12-03T12:00:00Z");
const RG = "/subscriptions/sub-1/resourceGroups/Pool-RG";
const VM = `${RG}/providers/Microsoft.Compute/virtualMachines/Pool-VM-1`;

let tenantKey = generateKeyPairSync("rsa", { modulusLength: 2048 });
let strangerKey = generateKeyPairSync("rsa", { modulusLength: 2048 });

/** The tenant's key set, as its discovery endpoint serves it, counting how often it is read. */
function jwks() {
	let reads = 0;
	let keys = new TenantKeys(TENANT, {
		clock: () => clock.now,
		fetch: async () => {
			reads++;
			return Response.json({
				keys: [{ ...tenantKey.publicKey.export({ format: "jwk" }), kid: "tenant-key", use: "sig" }],
			});
		},
	});
	let clock = { now: NOW };
	return { keys, clock, reads: () => reads };
}

/** A token as the metadata service gives a pool VM's managed identity, signed with `key`. */
function token(
	claims: Record<string, unknown> = {},
	options: { key?: KeyObject; kid?: string; alg?: string } = {},
) {
	let header = Buffer.from(
		JSON.stringify({ alg: options.alg ?? "RS256", typ: "JWT", kid: options.kid ?? "tenant-key" }),
	).toString("base64url");
	let payload = Buffer.from(JSON.stringify({
		iss: `https://sts.windows.net/${TENANT}/`,
		aud: AUDIENCE,
		tid: TENANT,
		oid: "aaaaaaaa-0000-0000-0000-000000000001",
		iat: NOW / 1000 - 60,
		nbf: NOW / 1000 - 60,
		exp: NOW / 1000 + 3600,
		xms_mirid: VM,
		...claims,
	})).toString("base64url");
	let signature = sign(
		"RSA-SHA256",
		Buffer.from(`${header}.${payload}`),
		options.key ?? tenantKey.privateKey,
	).toString("base64url");
	return `${header}.${payload}.${signature}`;
}

const CONFIG: PoolAttestationConfig = {
	tenant: TENANT,
	audience: AUDIENCE,
	resources: [RG.toLowerCase()],
};

async function refused(promise: Promise<unknown>) {
	let error = await promise.then(() => undefined, (caught: unknown) => caught);
	expect(error).toBeInstanceOf(AttestationRefused);
	return error as AttestationRefused;
}

describe("a pool machine's attestation", () => {
	it("names the virtual machine a system-assigned identity's token is for, lower-cased", async () => {
		let { keys } = jwks();
		expect(await attestedMachine(CONFIG, keys, token(), NOW)).toEqual({
			resourceId: VM.toLowerCase(),
			name: "pool-vm-1",
			issuedAt: NOW - 60_000,
		});
	});

	it("names the virtual machine, not the identity, for a user-assigned identity", async () => {
		let { keys } = jwks();
		let identity = `${RG}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/pool-id`;
		let attested = await attestedMachine(
			CONFIG,
			keys,
			token({ xms_mirid: identity, xms_az_rid: VM }),
			NOW,
		);
		expect(attested.resourceId).toBe(VM.toLowerCase());
		// An identity's own ID is no machine.
		let identityOnly = await refused(
			attestedMachine(CONFIG, keys, token({ xms_mirid: identity }), NOW),
		);
		expect(identityOnly.code).toBe("attestation-not-a-vm");
	});

	it("refuses a Uniform scale set's ID, which all its instances share", async () => {
		let { keys } = jwks();
		let error = await refused(attestedMachine(
			CONFIG,
			keys,
			token({ xms_mirid: `${RG}/providers/Microsoft.Compute/virtualMachineScaleSets/pool` }),
			NOW,
		));
		expect(error.code).toBe("attestation-not-a-vm");
		// Nor is a name no VM can have.
		for (let name of ["has space", "x".repeat(65), "..", "a/b"]) {
			let odd = await refused(attestedMachine(
				CONFIG,
				keys,
				token({ xms_mirid: `${RG}/providers/Microsoft.Compute/virtualMachines/${name}` }),
				NOW,
			));
			expect(odd.code, name).toBe("attestation-not-a-vm");
		}
	});

	it("takes a Flexible scale set's own virtual machines, and nothing else of its resource group or elsewhere", async () => {
		let { keys } = jwks();
		let config = {
			...CONFIG,
			resources: [`${RG}/providers/Microsoft.Compute/virtualMachineScaleSets/pool`.toLowerCase()],
		};
		let member = `${RG}/providers/Microsoft.Compute/virtualMachines/pool_4c1c4e2b`;
		expect((await attestedMachine(config, keys, token({ xms_mirid: member }), NOW)).name)
			.toBe("pool_4c1c4e2b");
		for (let name of ["other-vm", "pool_", "poolside_1"]) {
			let error = await refused(attestedMachine(
				config,
				keys,
				token({ xms_mirid: `${RG}/providers/Microsoft.Compute/virtualMachines/${name}` }),
				NOW,
			));
			expect(error, name).toMatchObject({ code: "attestation-invalid", check: "not allowed" });
		}
		// A VM named as its members are, in another resource group or subscription, is none of them.
		for (
			let elsewhere of [
				member.replace("Pool-RG", "Other-RG"),
				member.replace("sub-1", "sub-2"),
			]
		) {
			let error = await refused(
				attestedMachine(config, keys, token({ xms_mirid: elsewhere }), NOW),
			);
			expect(error, elsewhere).toMatchObject({ code: "attestation-invalid", check: "not allowed" });
		}
	});

	it("tells apart a Flexible scale set's VMs that share one user-assigned identity, which alone may pair", async () => {
		let { keys } = jwks();
		let oid = "aaaaaaaa-0000-0000-0000-000000000001";
		let config = {
			...CONFIG,
			resources: [`${RG}/providers/Microsoft.Compute/virtualMachineScaleSets/pool`.toLowerCase()],
			principals: new Set([oid]),
		};
		let identity = `${RG}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/pool-id`;
		let members = ["pool_0a1b2c3d", "pool_4e5f6a7b"].map(name =>
			`${RG}/providers/Microsoft.Compute/virtualMachines/${name}`
		);
		let attested = [];
		for (let member of members) {
			let claims = { oid, xms_mirid: identity, xms_az_rid: member };
			attested.push((await attestedMachine(config, keys, token(claims), NOW)).resourceId);
		}
		expect(attested).toEqual(members.map(member => member.toLowerCase()));
		let stranger = await refused(attestedMachine(
			config,
			keys,
			token({
				oid: "bbbbbbbb-0000-0000-0000-000000000002",
				xms_mirid: identity,
				xms_az_rid: members[0],
			}),
			NOW,
		));
		expect(stranger.check).toBe("principal");
	});

	it("refuses a token anything about which is wrong, saying only that it is invalid", async () => {
		let { keys } = jwks();
		let cases: Array<[string, string]> = [
			[token({}, { key: strangerKey.privateKey }), "signature"],
			[token({}, { alg: "none" }), "algorithm"],
			[token({}, { kid: "someone-elses" }), "unknown key"],
			[token({ iss: "https://sts.windows.net/another-tenant/" }), "issuer"],
			[token({ aud: "api://somebody-else" }), "audience"],
			[token({ tid: "another-tenant" }), "tenant"],
			[token({ exp: NOW / 1000 - 301 }), "time"],
			[token({ nbf: NOW / 1000 + 301 }), "time"],
			[token({ iat: undefined }), "time"],
			[token({ iat: NOW / 1000 + 301 }), "time"],
			[token({ xms_mirid: VM.replace("Pool-RG", "Other-RG") }), "not allowed"],
			["not.a.token", "not a token"],
		];
		for (let [value, check] of cases) {
			let error = await refused(attestedMachine(CONFIG, keys, value, NOW));
			expect(error, check).toMatchObject({ code: "attestation-invalid", check });
		}
		// The v2.0 issuer, and five minutes of disagreement about the time, are both fine.
		await attestedMachine(
			CONFIG,
			keys,
			token({
				iss: `https://login.microsoftonline.com/${TENANT}/v2.0`,
				exp: NOW / 1000 - 299,
				nbf: NOW / 1000 + 299,
			}),
			NOW,
		);
	});

	it("takes only the identities named, where some are", async () => {
		let { keys } = jwks();
		let config = { ...CONFIG, principals: new Set(["aaaaaaaa-0000-0000-0000-000000000001"]) };
		await attestedMachine(config, keys, token(), NOW);
		let error = await refused(
			attestedMachine(config, keys, token({ oid: "bbbbbbbb-0000-0000-0000-000000000002" }), NOW),
		);
		expect(error.check).toBe("principal");
	});

	it("reads the tenant's keys again at once after a read that failed, and takes only keys that verify", async () => {
		let reads = 0;
		let failing = true;
		let keys = new TenantKeys(TENANT, {
			clock: () => NOW,
			fetch: async () => {
				reads++;
				if (failing) return new Response(null, { status: 503 });
				return Response.json({
					keys: [
						{ ...tenantKey.publicKey.export({ format: "jwk" }), kid: "tenant-key", use: "sig" },
						{ ...strangerKey.publicKey.export({ format: "jwk" }), kid: "enc-key", use: "enc" },
						{
							...strangerKey.publicKey.export({ format: "jwk" }),
							kid: "encrypt-ops",
							key_ops: ["encrypt"],
						},
						{
							...strangerKey.publicKey.export({ format: "jwk" }),
							kid: "verify-ops",
							key_ops: ["verify"],
						},
					],
				});
			},
		});
		// The tenant didn't answer: that is no refusal of the token, and the next one asks again.
		let error = await attestedMachine(CONFIG, keys, token(), NOW).catch((caught: unknown) =>
			caught
		);
		expect(error).not.toBeInstanceOf(AttestationRefused);
		failing = false;
		await attestedMachine(CONFIG, keys, token(), NOW);
		expect(reads).toBe(2);
		for (let kid of ["enc-key", "encrypt-ops"]) {
			let encryption = await refused(
				attestedMachine(CONFIG, keys, token({}, { key: strangerKey.privateKey, kid }), NOW),
			);
			expect(encryption.check, kid).toBe("unknown key");
		}
		await attestedMachine(
			CONFIG,
			keys,
			token({}, { key: strangerKey.privateKey, kid: "verify-ops" }),
			NOW,
		);
	});

	it("reads the tenant's keys again once a day, and takes no key the tenant has since removed", async () => {
		let reads = 0;
		let published = [{ ...tenantKey.publicKey.export({ format: "jwk" }), kid: "tenant-key" }];
		let clock = { now: NOW };
		let keys = new TenantKeys(TENANT, {
			clock: () => clock.now,
			fetch: async () => {
				reads++;
				return Response.json({ keys: published });
			},
		});
		await attestedMachine(CONFIG, keys, token(), NOW);
		published = [{ ...strangerKey.publicKey.export({ format: "jwk" }), kid: "rotated-key" }];
		clock.now += 24 * 60 * 60_000 - 1;
		await attestedMachine(CONFIG, keys, token(), NOW);
		expect(reads).toBe(1);
		clock.now += 1;
		let removed = await refused(attestedMachine(CONFIG, keys, token(), NOW));
		expect(removed.check).toBe("unknown key");
		expect(reads).toBe(2);
		await attestedMachine(
			CONFIG,
			keys,
			token({}, { key: strangerKey.privateKey, kid: "rotated-key" }),
			NOW,
		);
		expect(reads).toBe(2);
	});

	it("keeps the keys it has when the tenant's set holds no signing key, and asks again", async () => {
		let reads = 0;
		let served: unknown = {
			keys: [{ ...tenantKey.publicKey.export({ format: "jwk" }), kid: "tenant-key" }],
		};
		let clock = { now: NOW };
		let keys = new TenantKeys(TENANT, {
			clock: () => clock.now,
			fetch: async () => {
				reads++;
				return Response.json(served);
			},
		});
		await attestedMachine(CONFIG, keys, token(), NOW);
		let encryptionOnly = {
			...strangerKey.publicKey.export({ format: "jwk" }),
			kid: "enc-key",
			use: "enc",
		};
		for (let set of [{ keys: [] }, { keys: "none" }, {}, { keys: [encryptionOnly] }]) {
			served = set;
			clock.now += 60_000;
			// A set with nothing to sign with is a read that failed: no refusal, and asked again.
			let error = await attestedMachine(CONFIG, keys, token({}, { kid: "new-key" }), NOW).catch((
				caught: unknown,
			) => caught);
			expect(error, JSON.stringify(set)).toBeInstanceOf(Error);
			expect(error, JSON.stringify(set)).not.toBeInstanceOf(AttestationRefused);
			await attestedMachine(CONFIG, keys, token(), NOW);
		}
		expect(reads).toBe(5);
	});

	it("reads the tenant's keys again for a key it hasn't seen, at most once a minute", async () => {
		let { keys, clock, reads } = jwks();
		await attestedMachine(CONFIG, keys, token(), NOW);
		expect(reads()).toBe(1);
		await attestedMachine(CONFIG, keys, token(), NOW);
		expect(reads()).toBe(1);
		await refused(attestedMachine(CONFIG, keys, token({}, { kid: "new-key" }), NOW));
		await refused(attestedMachine(CONFIG, keys, token({}, { kid: "new-key" }), NOW));
		expect(reads()).toBe(1);
		clock.now += 60_000;
		await refused(attestedMachine(CONFIG, keys, token({}, { kid: "new-key" }), NOW));
		expect(reads()).toBe(2);
	});
});
