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
	"EA:7A:25:25:5D:11:1F:C3:CE:4C:B8:FA:BE:3A:DF:9C:27:BB:E6:DB:20:3F:95:50:66:BA:B4:C5:A7:1F:3D:08",
	"DD:CD:1E:8A:20:63:8D:4A:AF:F7:20:1B:B1:D5:64:52:AC:D2:C7:59:F1:68:6B:DC:38:F7:3D:D1:57:32:BD:C2",
];
let azureChain: Promise<string> | undefined;

async function readAzureChain(): Promise<string> {
	let bundle = await readFile(new URL("./pool-imds-chain.pem", import.meta.url), "utf8");
	let certificates = bundle.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g);
	if (
		!certificates || certificates.length !== INTERMEDIATE_FINGERPRINTS.length
		|| certificates.some((pem, index) =>
			new X509Certificate(pem).fingerprint256 !== INTERMEDIATE_FINGERPRINTS[index]
		)
	) {
		throw new Error("Azure IMDS intermediate certificates don't match the configured fingerprints");
	}
	return certificates.join("\n") + "\n";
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
		await writeFile(chainPath, chain);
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
		if (
			pem.split("-----BEGIN CERTIFICATE-----").length !== 2
			|| !metadataSigner(new X509Certificate(pem))
		) {
			return refused("IMDS signer name");
		}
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
		if (verified !== 0) return refused("IMDS certificate chain");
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
