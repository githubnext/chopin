import { expect, spyOn, test } from "bun:test";
import { azureSubscription, azureVm, imdsFixture } from "./pool-imds.test-fixtures";
import { verifyImdsDocument } from "./pool-imds";

const openssl = Bun.which("openssl")!;

test("verifies the Azure VM identity inside a trusted CMS signature", async () => {
	let fixture = imdsFixture();
	try {
		let now = new Date();
		let verified = await verifyImdsDocument(
			fixture.document("0123456789", now),
			openssl,
			fixture.caFile,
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
		await expect(verifyImdsDocument(document, openssl, fixture.caFile)).rejects.toMatchObject({
			code: "attestation-invalid",
			check: "IMDS signer name",
		});
	} finally {
		fixture.close();
	}
});

test("a metadata DNS name does not make a self-signed certificate trusted", async () => {
	let fixture = imdsFixture("metadata.azure.com", true);
	let unrelated = imdsFixture();
	let warning = spyOn(console, "warn").mockImplementation(() => {});
	try {
		let document = fixture.document("0123456789", new Date());
		await expect(verifyImdsDocument(document, openssl, unrelated.caFile)).rejects.toMatchObject({
			code: "attestation-invalid",
			check: "IMDS certificate chain",
		});
		expect(warning).toHaveBeenCalledTimes(1);
		expect(warning.mock.calls[0]?.[0]).toMatch(
			/^chopin: Azure IMDS certificate chain refused issuer="CN=metadata\.azure\.com" issuerSha256=not-pinned leafSha256=(?:[\dA-F]{2}:){31}[\dA-F]{2} authorityKeyId=/,
		);
	} finally {
		warning.mockRestore();
		fixture.close();
		unrelated.close();
	}
});
