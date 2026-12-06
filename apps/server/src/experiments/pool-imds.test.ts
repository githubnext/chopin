import { expect, spyOn, test } from "bun:test";
import { azureSubscription, azureVm, imdsFixture, imdsKeys } from "./pool-imds.test-fixtures";
import { verifyImdsDocument } from "./pool-imds";

const openssl = Bun.which("openssl")!;

test("verifies the Azure VM identity inside a trusted CMS signature", async () => {
	let fixture = imdsFixture();
	try {
		let now = new Date();
		let verified = await verifyImdsDocument(
			fixture.document("0123456789", now),
			openssl,
			fixture.trust,
		);
		expect(verified).toEqual({
			nonce: "0123456789",
			vmId: azureVm,
			subscriptionId: azureSubscription,
			createdAt: Math.floor(now.getTime() / 1000) * 1000,
			expiresAt: Math.floor(now.getTime() / 1000) * 1000 + 60_000,
		});
	} finally {
		fixture.close();
	}
});

test("a trusted certificate still needs an Azure metadata DNS name in its SAN", async () => {
	let fixture = imdsFixture("non-azure.example");
	try {
		let document = fixture.document("0123456789", new Date());
		await expect(verifyImdsDocument(document, openssl, fixture.trust)).rejects.toMatchObject({
			code: "attestation-invalid",
			check: "IMDS signer name",
		});
	} finally {
		fixture.close();
	}
});

test("a pinned issuer can sign a metadata subject when the leaf has no SAN", async () => {
	let fixture = imdsFixture(null);
	try {
		await expect(fixture.verify(fixture.document("0123456789", new Date())))
			.resolves.toMatchObject({ vmId: azureVm });
	} finally {
		fixture.close();
	}
});

test("a metadata DNS name does not make a self-signed certificate trusted", async () => {
	let fixture = imdsFixture("metadata.azure.com", true);
	try {
		let document = fixture.document("0123456789", new Date());
		await expect(fixture.verify(document)).rejects.toMatchObject({
			code: "attestation-issuer-unpinned",
			check: "IMDS certificate issuer",
		});
	} finally {
		fixture.close();
	}
});

test("the production verifier ignores an external CA store and reports an unpinned issuer once", async () => {
	let fixture = imdsFixture("metadata.azure.com");
	let saved = process.env.SSL_CERT_FILE;
	process.env.SSL_CERT_FILE = fixture.caFile;
	let warning = spyOn(console, "warn").mockImplementation(() => {});
	try {
		let document = fixture.document("0123456789", new Date());
		await expect(fixture.verify(document)).resolves.toMatchObject({ vmId: azureVm });
		for (let attempt = 0; attempt < 2; attempt++) {
			await expect(verifyImdsDocument(document, openssl)).rejects.toMatchObject({
				code: "attestation-issuer-unpinned",
				check: "IMDS certificate issuer",
			});
		}
		expect(warning).toHaveBeenCalledTimes(1);
		expect(warning.mock.calls[0]?.[0]).toMatch(
			/^chopin: Azure IMDS issuer is not pinned issuer="CN=Test issuing CA" authorityKeyIdSha256=/,
		);
	} finally {
		warning.mockRestore();
		if (saved === undefined) delete process.env.SSL_CERT_FILE;
		else process.env.SSL_CERT_FILE = saved;
		fixture.close();
	}
});

test("an allowed issuing certificate still needs a pinned root", async () => {
	let fixture = imdsFixture("metadata.azure.com");
	let unrelated = imdsFixture();
	try {
		let trust = { issuers: fixture.trust.issuers, roots: unrelated.trust.roots };
		await expect(verifyImdsDocument(fixture.document("0123456789", new Date()), openssl, trust))
			.rejects.toMatchObject({ code: "attestation-invalid", check: "IMDS certificate chain" });
	} finally {
		fixture.close();
		unrelated.close();
	}
});

test("a pinned issuing chain with an expired certificate is refused", async () => {
	let fixture = imdsFixture("metadata.azure.com", false, true);
	try {
		await expect(fixture.verify(fixture.document("0123456789", new Date()))).rejects.toMatchObject({
			code: "attestation-invalid",
			check: "IMDS certificate chain",
		});
	} finally {
		fixture.close();
	}
});

/** Why `verifyImdsDocument` refused, or what it read. */
async function verdict(promise: Promise<unknown>) {
	try {
		return { read: await promise };
	} catch (error) {
		return { refused: (error as { check?: string }).check };
	}
}

test("refuses a document whose signed content was changed, or whose signature isn't plain base64", async () => {
	let fixture = imdsFixture();
	try {
		let document = fixture.document("0123456789", new Date());
		let der = Buffer.from(document.signature, "base64");
		let tampered = Buffer.from(der);
		tampered[der.indexOf(Buffer.from("0123456789"))] = "9".charCodeAt(0);
		expect(
			await verdict(
				verifyImdsDocument(
					{ ...document, signature: tampered.toString("base64") },
					openssl,
					fixture.trust,
				),
			),
		).toEqual({ refused: "IMDS signature" });
		for (
			let signature of [
				`${document.signature}\n`,
				document.signature.replace(/(.{64})/g, "$1\n"),
				`${document.signature}=`,
				"",
			]
		) {
			expect(await verdict(verifyImdsDocument({ ...document, signature }, openssl, fixture.trust)))
				.toEqual({ refused: "IMDS encoding" });
		}
	} finally {
		fixture.close();
	}
});

test("takes a signer named metadata.azure.com or a name under it, and no other name", async () => {
	// One set of keys for every name: each chain differs only in its leaf's name.
	let keys = imdsKeys();
	for (
		let [dns, taken] of [
			["metadata.azure.com", true],
			["imds.metadata.azure.com", true],
			["eastus.metadata.azure.com", true],
			["*.metadata.azure.com", true],
			["*.azure.com", false],
			["metadata.azure.com.example", false],
			["eastus.metadata.azure.com.example", false],
			["xmetadata.azure.com", false],
		] as const
	) {
		let fixture = imdsFixture(dns, false, false, keys);
		try {
			let read = await verdict(
				verifyImdsDocument(fixture.document("0123456789", new Date()), openssl, fixture.trust),
			);
			expect([dns, "read" in read ? "taken" : read.refused]).toEqual([
				dns,
				taken ? "taken" : "IMDS signer name",
			]);
		} finally {
			fixture.close();
		}
	}
});

test("refuses timestamps Azure doesn't write, and claims that aren't the VM's identity", async () => {
	let fixture = imdsFixture();
	try {
		let now = new Date();
		for (
			let [fields, check] of [
				[{
					timeStamp: { createdOn: "02/30/26 10:00:00 -0000", expiresOn: "03/01/26 10:00:00 -0000" },
				}, "IMDS timestamp"],
				[{
					timeStamp: {
						createdOn: "x02/03/26 10:00:00 -0000",
						expiresOn: "02/03/26 11:00:00 -0000",
					},
				}, "IMDS timestamp"],
				[{
					timeStamp: {
						createdOn: "02/03/26 10:00:00 -0000x",
						expiresOn: "02/03/26 11:00:00 -0000",
					},
				}, "IMDS timestamp"],
				[{
					timeStamp: { createdOn: "02/03/26 25:00:00 -0000", expiresOn: "02/03/26 11:00:00 -0000" },
				}, "IMDS timestamp"],
				[{ vmId: "not-a-vm" }, "IMDS claims"],
				[{ subscriptionId: 7 }, "IMDS claims"],
				[{ timeStamp: { createdOn: "02/03/26 10:00:00 -0000" } }, "IMDS claims"],
			] as const
		) {
			let document = fixture.document("0123456789", now, fields);
			expect([fields, await verdict(verifyImdsDocument(document, openssl, fixture.trust))])
				.toEqual([
					fields,
					{ refused: check },
				]);
		}
		let upper = fixture.document("0123456789", now, {
			vmId: azureVm.toUpperCase(),
			subscriptionId: azureSubscription.toUpperCase(),
		});
		expect(await verdict(verifyImdsDocument(upper, openssl, fixture.trust))).toMatchObject({
			read: { vmId: azureVm, subscriptionId: azureSubscription },
		});
	} finally {
		fixture.close();
	}
});
