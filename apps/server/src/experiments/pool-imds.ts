import { X509Certificate } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { AttestationRefused } from "./pool-attestation";

export const imdsResponse = z.object({
	encoding: z.literal("pkcs7"),
	signature: z.string().min(1).max(16_384),
});

const INTERMEDIATE_FINGERPRINTS = [
	"61:79:9E:35:94:F6:FA:6C:9F:61:90:31:E4:A3:C9:F6:43:FD:A3:8C:08:37:04:A5:07:5E:57:09:A2:1B:1A:B7",
	"8A:7B:34:C8:E8:2E:FB:3B:5B:41:66:71:23:07:29:FA:D2:E2:62:79:38:3F:B2:99:3E:D2:92:0B:D6:E2:12:41",
	"36:A5:2B:C5:A5:1C:A9:0D:F1:8A:1B:AF:F9:29:82:30:15:82:A5:4C:2B:BE:4F:8D:61:8D:96:D2:E8:30:A5:01",
	"27:B1:22:BC:1D:BE:12:C8:8B:1A:CB:EB:C3:30:30:BD:BC:CF:4D:E7:24:EC:8E:82:26:65:13:D0:79:7C:09:7A",
	"C7:2C:4B:58:52:2E:E0:34:B4:9A:26:EE:82:2B:C4:D6:7C:8D:34:87:56:C5:BB:37:3B:6A:2D:7B:82:1A:97:B0",
	"EA:7A:25:25:5D:11:1F:C3:CE:4C:B8:FA:BE:3A:DF:9C:27:BB:E6:DB:20:3F:95:50:66:BA:B4:C5:A7:1F:3D:08",
	"AC:8E:A9:F2:87:4F:D3:68:A3:E7:78:B1:A0:B1:65:EE:89:8D:B9:B9:68:7C:17:ED:CD:C7:69:08:AB:58:C8:2C",
	"16:B7:4B:33:5C:6F:98:01:CF:C4:99:E3:9C:C2:92:F6:D1:3C:51:91:BE:87:12:62:26:40:38:19:DA:4A:D2:13",
	"88:54:51:30:7A:4A:BF:29:8B:B2:8A:DD:79:3E:C7:82:66:29:B0:57:EC:A7:9E:6F:51:DC:51:F4:2C:D6:4A:2D",
	"6E:BF:F9:27:29:7A:5B:3A:AF:5E:AE:67:22:52:C3:6A:51:58:47:3F:A5:BB:F0:E2:95:08:D5:52:83:58:F8:3B",
	"D9:28:0D:DA:01:FC:DF:E2:08:95:5C:C7:FB:EF:27:C3:90:9C:0A:05:D2:C2:E2:4E:27:DB:B3:3C:3B:E5:88:9C",
	"B2:AB:E8:46:72:54:86:95:C1:11:FF:9A:9D:6D:8D:55:EA:BA:BF:2F:C3:11:D0:2E:CF:86:A9:3C:D7:FC:E3:61",
	"38:D8:95:F5:10:5B:C2:54:58:22:C1:7A:24:44:F4:B0:EA:3D:29:8D:2C:15:A3:82:96:AA:72:95:A3:D8:5C:E9",
	"DD:CD:1E:8A:20:63:8D:4A:AF:F7:20:1B:B1:D5:64:52:AC:D2:C7:59:F1:68:6B:DC:38:F7:3D:D1:57:32:BD:C2",
];
type AzureChain = { pem: string; certificates: X509Certificate[] };
let azureChain: Promise<AzureChain> | undefined;

async function readAzureChain(): Promise<AzureChain> {
	let bundle = await readFile(new URL("./pool-imds-chain.pem", import.meta.url), "utf8");
	let certificates =
		(bundle.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? [])
			.map(pem => new X509Certificate(pem));
	if (
		certificates.length !== INTERMEDIATE_FINGERPRINTS.length
		|| certificates.some((certificate, index) =>
			certificate.fingerprint256 !== INTERMEDIATE_FINGERPRINTS[index]
		)
	) {
		throw new Error("Azure IMDS intermediate certificates don't match the configured fingerprints");
	}
	return {
		pem: certificates.map(certificate => certificate.toString().trimEnd()).join("\n") + "\n",
		certificates,
	};
}

const claims = z.object({
	nonce: z.string(),
	vmId: z.guid(),
	subscriptionId: z.guid(),
	timeStamp: z.object({ createdOn: z.string(), expiresOn: z.string() }),
});

function refused(check: string): never {
	throw new AttestationRefused("attestation-invalid", check);
}

function azureTime(value: string): number {
	let parts = /^(\d{2})\/(\d{2})\/(\d{2}) (\d{2}:\d{2}:\d{2}) -0000$/.exec(value);
	if (!parts) return refused("IMDS timestamp");
	let iso = `20${parts[3]}-${parts[1]}-${parts[2]}T${parts[4]}.000Z`;
	let ms = Date.parse(iso);
	if (!Number.isFinite(ms) || new Date(ms).toISOString() !== iso) return refused("IMDS timestamp");
	return ms;
}

function metadataSigner(signer: X509Certificate): boolean {
	if (signer.checkHost("metadata.azure.com", { subject: "never", wildcards: false })) return true;
	if (signer.checkHost("imds.metadata.azure.com", { subject: "never", partialWildcards: false })) {
		return true;
	}
	let names =
		signer.subjectAltName?.matchAll(/DNS:((?:[a-z\d-]+\.)+metadata\.azure\.com)(?=, |$)/gi) ?? [];
	return [...names].some(([, name]) =>
		signer.checkHost(name!, { subject: "never", wildcards: false })
	);
}

async function authorityKeyId(openssl: string, signerPath: string): Promise<string | undefined> {
	let process = Bun.spawn([
		openssl,
		"x509",
		"-in",
		signerPath,
		"-noout",
		"-ext",
		"authorityKeyIdentifier",
	], {
		env: {},
		stdin: "ignore",
		stdout: "pipe",
		stderr: "ignore",
		timeout: 5_000,
		killSignal: "SIGKILL",
	});
	let [status, output] = await Promise.all([process.exited, new Response(process.stdout).text()]);
	if (status !== 0) return undefined;
	return /^\s*(?:keyid:)?((?:[a-f\d]{2}:){7,63}[a-f\d]{2})\s*$/im.exec(output)?.[1];
}

export async function verifyImdsDocument(
	response: z.infer<typeof imdsResponse>,
	openssl: string,
	caFile = process.env.SSL_CERT_FILE,
) {
	let der = Buffer.from(response.signature, "base64");
	if (der.length === 0 || der.toString("base64") !== response.signature) {
		return refused("IMDS encoding");
	}
	let chain = await (azureChain ??= readAzureChain());
	let directory = await mkdtemp(join(tmpdir(), "chopin-imds-"));
	try {
		let signerPath = join(directory, "signer.pem");
		let chainPath = join(directory, "intermediates.pem");
		await writeFile(chainPath, chain.pem);
		// OpenSSL 3.0's CMS verifier does not use -certfile as an untrusted chain for this Azure response.
		let process = Bun.spawn([
			openssl,
			"cms",
			"-verify",
			"-verify_retcode",
			"-binary",
			"-inform",
			"DER",
			"-noverify",
			"-signer",
			signerPath,
		], {
			env: {},
			stdin: der,
			stdout: "pipe",
			stderr: "ignore",
			timeout: 5_000,
			killSignal: "SIGKILL",
		});
		let [status, content] = await Promise.all([
			process.exited,
			new Response(process.stdout).text(),
		]);
		if (status !== 0) return refused("IMDS signature");
		let pem = await readFile(signerPath, "utf8");
		if (pem.split("-----BEGIN CERTIFICATE-----").length !== 2) return refused("IMDS signer name");
		let signer = new X509Certificate(pem);
		if (!metadataSigner(signer)) return refused("IMDS signer name");
		let verified = await Bun.spawn([
			openssl,
			"verify",
			"-purpose",
			"sslserver",
			"-untrusted",
			chainPath,
			...(caFile ? ["-CAfile", caFile, "-no-CApath", "-no-CAstore"] : []),
			signerPath,
		], {
			env: {},
			stdin: "ignore",
			stdout: "ignore",
			stderr: "ignore",
			timeout: 5_000,
			killSignal: "SIGKILL",
		}).exited;
		if (verified !== 0) {
			let issuer = chain.certificates.find(candidate =>
				signer.checkIssued(candidate)
				&& signer.verify(candidate.publicKey)
			);
			let authority = await authorityKeyId(openssl, signerPath).catch(() => undefined);
			console.warn(
				`chopin: Azure IMDS certificate chain refused issuer=${
					JSON.stringify(signer.issuer.slice(0, 240))
				} issuerSha256=${
					issuer?.fingerprint256 ?? "not-pinned"
				} leafSha256=${signer.fingerprint256} authorityKeyId=${authority ?? "unavailable"}`,
			);
			return refused("IMDS certificate chain");
		}
		let parsed;
		try {
			parsed = claims.safeParse(JSON.parse(content));
		} catch {
			return refused("IMDS claims");
		}
		if (!parsed.success) return refused("IMDS claims");
		let { nonce, vmId, subscriptionId, timeStamp } = parsed.data;
		return {
			nonce,
			vmId: vmId.toLowerCase(),
			subscriptionId: subscriptionId.toLowerCase(),
			createdAt: azureTime(timeStamp.createdOn),
			expiresAt: azureTime(timeStamp.expiresOn),
		};
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}
