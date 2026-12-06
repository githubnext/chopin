import { describe, expect, it } from "bun:test";
import { generateKeyPairSync } from "node:crypto";

import { SignJWT, UnsecuredJWT } from "jose";

import { AttestationRefused, attestedMachine, inScaleSet, tenantKeys } from "./pool-attestation";

import type { KeyObject } from "node:crypto";
import type { PoolAttestationConfig } from "./pool-attestation";

const TENANT = "11111111-2222-3333-4444-555555555555";
const AUDIENCE = "https://management.azure.com/";
const NOW = Date.parse("2026-12-03T12:00:00Z");
const RG = "/subscriptions/sub-1/resourcegroups/pool-rg";
const SCALE_SET = `${RG}/providers/Microsoft.Compute/virtualMachineScaleSets/pool`;
const VM = `${RG}/providers/Microsoft.Compute/virtualMachines/pool_9f8e7d6c`;
const IDENTITY = `${RG}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/pool-vm`;
const OID = "aaaaaaaa-0000-0000-0000-000000000001";

let tenantKey = generateKeyPairSync("rsa", { modulusLength: 2048 });
let strangerKey = generateKeyPairSync("rsa", { modulusLength: 2048 });

/** The tenant's key set, as its keys endpoint serves it, counting how often it is read. */
function jwks(serve: () => Response = () =>
	Response.json({
		keys: [{ ...tenantKey.publicKey.export({ format: "jwk" }), kid: "tenant-key", use: "sig" }],
	}))
{
	let reads = 0;
	let keys = tenantKeys({
		fetch: async () => {
			reads++;
			return serve();
		},
	});
	return { keys, reads: () => reads };
}

/**
 * The claims Entra put in a real token the metadata service gave a Flexible scale set VM's
 * user-assigned identity for Azure Resource Manager, with the IDs and opaque values made up. Azure
 * lower-cases the resource group in both resource IDs.
 */
const AS_AZURE = {
	aud: AUDIENCE,
	iss: `https://sts.windows.net/${TENANT}/`,
	iat: NOW / 1000 - 60,
	nbf: NOW / 1000 - 60,
	exp: NOW / 1000 + 86_400,
	aio: "aio",
	appid: "cccccccc-0000-0000-0000-000000000003",
	appidacr: "2",
	idp: `https://sts.windows.net/${TENANT}/`,
	idtyp: "app",
	oid: OID,
	rh: "rh",
	sub: OID,
	tid: TENANT,
	uti: "uti",
	ver: "1.0",
	xms_act_fct: "9 3",
	xms_aud_guid: "dddddddd-0000-0000-0000-000000000004",
	xms_az_rid: VM,
	xms_ftd: "ftd",
	xms_idrel: "7 6",
	xms_mirid: IDENTITY,
	xms_rd: "rd",
	xms_sub_fct: "9 3",
	xms_tcdt: "1289241547",
};

/** A token with `claims` over Azure's, signed with `key`; a claim set to undefined is left out. */
function token(
	claims: Record<string, unknown> = {},
	options: { key?: KeyObject; kid?: string } = {},
): Promise<string> {
	let payload = Object.fromEntries(
		Object.entries({ ...AS_AZURE, ...claims }).filter(([, value]) => value !== undefined),
	);
	return new SignJWT(payload)
		.setProtectedHeader({ alg: "RS256", typ: "JWT", kid: options.kid ?? "tenant-key" })
		.sign(options.key ?? tenantKey.privateKey);
}

const CONFIG: PoolAttestationConfig = {
	tenant: TENANT,
	audience: AUDIENCE,
	resources: [RG],
	principals: new Set([OID]),
	identities: new Set([IDENTITY.toLowerCase()]),
};

async function refused(promise: Promise<unknown>) {
	let error = await promise.then(() => undefined, (caught: unknown) => caught);
	expect(error).toBeInstanceOf(AttestationRefused);
	return error as AttestationRefused;
}

describe("a pool machine's attestation", () => {
	it("takes a token as Azure's metadata service issues it, and names the virtual machine, lower-cased", async () => {
		let { keys } = jwks();
		expect(await attestedMachine(CONFIG, keys, await token(), NOW)).toEqual({
			resourceId: VM.toLowerCase(),
			name: "pool_9f8e7d6c",
			issuedAt: NOW - 60_000,
		});
	});

	it("refuses that token with any one claim changed, saying which check failed", async () => {
		let { keys } = jwks();
		let cases: Array<[Record<string, unknown>, string, string?]> = [
			// An app registration's audience, as a custom resource's token has it, and its v2 shape,
			// which names no virtual machine.
			[{ aud: "api://chopin-pool" }, "audience"],
			[{ aud: "dddddddd-0000-0000-0000-000000000004" }, "audience"],
			[{ iss: `https://login.microsoftonline.com/${TENANT}/v2.0` }, "issuer"],
			[{ ver: "2.0" }, "version"],
			[{ ver: undefined }, "version"],
			[{ iss: "https://sts.windows.net/another-tenant/" }, "issuer"],
			[{ tid: "99999999-0000-0000-0000-000000000009" }, "tenant"],
			// Another identity of the tenant: by object ID, or by resource ID.
			[{ oid: "bbbbbbbb-0000-0000-0000-000000000002" }, "principal"],
			[{ oid: undefined }, "principal"],
			[{ xms_mirid: IDENTITY.replace("pool-vm", "someone-else") }, "identity"],
			[{ xms_mirid: undefined }, "identity"],
			// A system-assigned identity's token names the VM in xms_mirid, and no identity of ours.
			[{ xms_mirid: VM, xms_az_rid: undefined }, "identity"],
			[{ xms_az_rid: VM.replace("pool-rg", "other-rg") }, "not allowed"],
			[{ xms_az_rid: VM.replace("sub-1", "sub-2") }, "not allowed"],
			[{ exp: NOW / 1000 - 301 }, "time"],
			[{ nbf: NOW / 1000 + 301 }, "time"],
			[{ iat: undefined }, "time"],
			[{ iat: NOW / 1000 + 301 }, "time"],
			[{ nbf: String(NOW / 1000 - 60) }, "time"],
		];
		for (let [claims, check] of cases) {
			let error = await refused(attestedMachine(CONFIG, keys, await token(claims), NOW));
			expect(error, JSON.stringify(claims)).toMatchObject({ code: "attestation-invalid", check });
		}
		// No VM named, or something that isn't one.
		for (
			let named of [
				undefined,
				SCALE_SET,
				`${SCALE_SET}/virtualMachines/0`,
				IDENTITY,
				...["has space", "x".repeat(65), "..", "a/b"].map(name =>
					`${RG}/providers/Microsoft.Compute/virtualMachines/${name}`
				),
			]
		) {
			let error = await refused(
				attestedMachine(CONFIG, keys, await token({ xms_az_rid: named }), NOW),
			);
			expect(error, String(named)).toMatchObject({ code: "attestation-not-a-vm" });
		}
		// Five minutes of disagreement about the time is fine.
		await attestedMachine(
			CONFIG,
			keys,
			await token({ exp: NOW / 1000 - 299, nbf: NOW / 1000 + 299, iat: NOW / 1000 + 299 }),
			NOW,
		);
	});

	it("refuses a token not signed with one of the tenant's keys, or not a token at all", async () => {
		let { keys } = jwks();
		let cases: Array<[string, string]> = [
			[await token({}, { key: strangerKey.privateKey }), "signature"],
			[await token({}, { kid: "someone-elses" }), "unknown key"],
			[new UnsecuredJWT(AS_AZURE).encode(), "algorithm"],
			["not.a.token", "not a token"],
			["", "not a token"],
		];
		for (let [value, check] of cases) {
			let error = await refused(attestedMachine(CONFIG, keys, value, NOW));
			expect(error, check).toMatchObject({ code: "attestation-invalid", check });
		}
	});

	it("takes a Flexible scale set's own virtual machines, and nothing else of its resource group or elsewhere", async () => {
		let { keys } = jwks();
		let config = { ...CONFIG, resources: [SCALE_SET.toLowerCase()] };
		expect((await attestedMachine(config, keys, await token(), NOW)).name).toBe("pool_9f8e7d6c");
		for (let name of ["other-vm", "pool_", "poolside_1"]) {
			let error = await refused(attestedMachine(
				config,
				keys,
				await token({ xms_az_rid: `${RG}/providers/Microsoft.Compute/virtualMachines/${name}` }),
				NOW,
			));
			expect(error, name).toMatchObject({ code: "attestation-invalid", check: "not allowed" });
		}
	});

	it("tells apart a Flexible scale set's VMs that share one user-assigned identity", async () => {
		let { keys } = jwks();
		let members = ["pool_0a1b2c3d", "pool_4e5f6a7b"].map(name =>
			`${RG}/providers/Microsoft.Compute/virtualMachines/${name}`
		);
		let attested = [];
		for (let member of members) {
			attested.push(
				(await attestedMachine(CONFIG, keys, await token({ xms_az_rid: member }), NOW)).resourceId,
			);
		}
		expect(attested).toEqual(members.map(member => member.toLowerCase()));
	});

	it("pairs a Windows pool VM exactly as a Linux one: each scale set's VMs by their own resource IDs, whatever their OS", async () => {
		let { keys } = jwks();
		let set = (os: string) =>
			`${RG}/providers/Microsoft.Compute/virtualMachineScaleSets/pool-${os}`;
		let identity = (os: string) =>
			`${RG}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/pool-${os}`;
		let oid = { linux: OID, windows: "aaaaaaaa-0000-0000-0000-000000000009" };
		let config = {
			...CONFIG,
			resources: [set("linux").toLowerCase(), set("windows").toLowerCase()],
			principals: new Set(Object.values(oid)),
			identities: new Set([identity("linux").toLowerCase(), identity("windows").toLowerCase()]),
		};
		let attested = [];
		for (let os of ["linux", "windows"] as const) {
			for (let suffix of ["0a1b2c3d", "4e5f6a7b"]) {
				let vm = `${RG}/providers/Microsoft.Compute/virtualMachines/pool-${os}_${suffix}`;
				let claims = { xms_az_rid: vm, xms_mirid: identity(os), oid: oid[os], sub: oid[os] };
				attested.push((await attestedMachine(config, keys, await token(claims), NOW)).name);
			}
		}
		expect(attested).toEqual([
			"pool-linux_0a1b2c3d",
			"pool-linux_4e5f6a7b",
			"pool-windows_0a1b2c3d",
			"pool-windows_4e5f6a7b",
		]);
	});

	it("reads the tenant's keys again after a read that failed, which is no refusal, and takes no key the tenant publishes for encryption", async () => {
		let failing = true;
		let { keys, reads } = jwks(() =>
			failing ? new Response(null, { status: 503 }) : Response.json({
				keys: [
					{ ...tenantKey.publicKey.export({ format: "jwk" }), kid: "tenant-key", use: "sig" },
					{ ...strangerKey.publicKey.export({ format: "jwk" }), kid: "enc-key", use: "enc" },
					{
						...strangerKey.publicKey.export({ format: "jwk" }),
						kid: "encrypt-ops",
						key_ops: ["encrypt"],
					},
				],
			})
		);
		// The tenant didn't answer: no refusal of the token, and the next one asks again.
		let error = await attestedMachine(CONFIG, keys, await token(), NOW).catch((caught: unknown) =>
			caught
		);
		expect(error).toBeInstanceOf(Error);
		expect(error).not.toBeInstanceOf(AttestationRefused);
		failing = false;
		await attestedMachine(CONFIG, keys, await token(), NOW);
		expect(reads()).toBe(2);
		for (let kid of ["enc-key", "encrypt-ops"]) {
			let encryption = await refused(
				attestedMachine(CONFIG, keys, await token({}, { key: strangerKey.privateKey, kid }), NOW),
			);
			expect(encryption.check, kid).toBe("unknown key");
		}
	});

	it("reads the tenant's keys once for many tokens, and not again at once for a key it hasn't seen", async () => {
		let { keys, reads } = jwks();
		await attestedMachine(CONFIG, keys, await token(), NOW);
		await attestedMachine(CONFIG, keys, await token(), NOW);
		expect(reads()).toBe(1);
		await refused(attestedMachine(CONFIG, keys, await token({}, { kid: "new-key" }), NOW));
		await refused(attestedMachine(CONFIG, keys, await token({}, { kid: "new-key" }), NOW));
		expect(reads()).toBe(1);
	});
});

describe("the copier set", () => {
	const SET =
		"/subscriptions/sub/resourcegroups/pool/providers/microsoft.compute/virtualmachinescalesets/copiers";
	const VMS = "/subscriptions/sub/resourcegroups/pool/providers/microsoft.compute/virtualmachines";
	it("takes a virtual machine of that Flexible scale set alone, as it paired, and no near miss", () => {
		expect(inScaleSet(SET, `${VMS}/copiers_ab12cd34`)).toBe(true);
		// Resource IDs as they pair are lower-cased; one that isn't is read the same.
		expect(inScaleSet(SET, `${VMS.replace("pool", "Pool")}/Copiers_AB12CD34`)).toBe(true);
		for (
			let id of [
				// Another scale set whose name begins with the copier set's.
				`${VMS}/copiers_x_ab12cd34`,
				`${VMS}/copiersextra_ab12cd34`,
				`${VMS}/copiers_`,
				`${VMS}/copiers`,
				// The same name in another resource group, or another subscription.
				"/subscriptions/sub/resourcegroups/pool2/providers/microsoft.compute/virtualmachines/copiers_ab12cd34",
				"/subscriptions/other/resourcegroups/pool/providers/microsoft.compute/virtualmachines/copiers_ab12cd34",
				// A machine that paired with no VM's identity, or the set itself.
				`/test/machines/${crypto.randomUUID()}`,
				SET,
			]
		) {
			expect([id, inScaleSet(SET, id)]).toEqual([id, false]);
		}
		expect(inScaleSet(SET, undefined)).toBe(false);
		expect(inScaleSet(`${VMS}/copiers_ab12cd34`, `${VMS}/copiers_ab12cd34`)).toBe(false);
	});
});
