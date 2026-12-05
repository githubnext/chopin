import { createHash, X509Certificate } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { AttestationRefused } from "./pool-attestation";

export const imdsResponse = z.object({
	encoding: z.literal("pkcs7"),
	signature: z.string().min(1).max(16_384),
});

// Microsoft Azure Certificate Authority details: https://learn.microsoft.com/azure/security/fundamentals/azure-ca-details
const INTERMEDIATE_FINGERPRINTS = [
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
];
const ROOT_FINGERPRINTS = [
	"87:75:5C:FE:88:BD:B0:D1:09:9D:CD:ED:3E:AE:11:4B:A9:76:E6:64:B3:24:8E:E3:DC:64:9E:35:7F:17:E8:A7",
	"6A:17:05:83:DB:58:41:51:E1:C4:54:EE:CA:2A:64:CC:5D:8E:48:4A:5B:D1:15:6E:72:0B:44:58:65:4E:E9:E5",
];
export type ImdsTrust = { issuers: readonly X509Certificate[]; roots: readonly X509Certificate[] };
export type ImdsVerifier = (
	response: z.infer<typeof imdsResponse>,
) => ReturnType<typeof verifyImdsDocument>;
let pinnedTrust: Promise<ImdsTrust> | undefined;
let loggedIssuers = new Set<string>();

async function pinnedCertificates(file: string, fingerprints: readonly string[]) {
	let bundle = await readFile(new URL(file, import.meta.url), "utf8");
	let certificates =
		(bundle.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? [])
			.map(pem => new X509Certificate(pem));
	if (
		certificates.length !== fingerprints.length
		|| certificates.some((certificate, index) => certificate.fingerprint256 !== fingerprints[index])
	) {
		throw new Error(`Azure IMDS certificates in ${file} don't match the configured fingerprints`);
	}
	return certificates;
}

export async function microsoftImdsTrust(): Promise<ImdsTrust> {
	let [issuers, roots] = await Promise.all([
		pinnedCertificates("./pool-imds-chain.pem", INTERMEDIATE_FINGERPRINTS),
		pinnedCertificates("./pool-imds-roots.pem", ROOT_FINGERPRINTS),
	]);
	return { issuers, roots };
}

const claims = z.object({
	nonce: z.string(),
	vmId: z.guid(),
	subscriptionId: z.guid(),
	timeStamp: z.object({ createdOn: z.string(), expiresOn: z.string() }),
});

function refused(
	check: string,
	code: "attestation-invalid" | "attestation-issuer-unpinned" = "attestation-invalid",
): never {
	throw new AttestationRefused(code, check);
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
	let san = signer.subjectAltName;
	let subject: "never" | "default" = san ? "never" : "default";
	if (signer.checkHost("metadata.azure.com", { subject, wildcards: false })) return true;
	if (signer.checkHost("imds.metadata.azure.com", { subject, partialWildcards: false })) {
		return true;
	}
	let names = san
		? san.matchAll(/DNS:((?:[a-z\d-]+\.)+metadata\.azure\.com)(?=, |$)/gi)
		: signer.subject.matchAll(/^CN=((?:[a-z\d-]+\.)+metadata\.azure\.com)$/gim);
	return [...names].some(([, name]) => signer.checkHost(name!, { subject, wildcards: false }));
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
	trust?: ImdsTrust,
) {
	let der = Buffer.from(response.signature, "base64");
	if (der.length === 0 || der.toString("base64") !== response.signature) {
		return refused("IMDS encoding");
	}
	let chain = trust ?? await (pinnedTrust ??= microsoftImdsTrust());
	let directory = await mkdtemp(join(tmpdir(), "chopin-imds-"));
	try {
		let signerPath = join(directory, "signer.pem");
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
		let issuer = chain.issuers.find(candidate =>
			signer.checkIssued(candidate) && signer.verify(candidate.publicKey)
		);
		if (!issuer) {
			let authority = await authorityKeyId(openssl, signerPath).catch(() => undefined);
			let authorityHash = authority
				? createHash("sha256").update(Buffer.from(authority.replaceAll(":", ""), "hex")).digest(
					"hex",
				)
				: undefined;
			let name = signer.issuer.slice(0, 240);
			let marker = authorityHash ?? name;
			if (!loggedIssuers.has(marker)) {
				if (loggedIssuers.size >= 256) loggedIssuers.delete(loggedIssuers.values().next().value!);
				loggedIssuers.add(marker);
				console.warn(
					`chopin: Azure IMDS issuer is not pinned issuer=${
						JSON.stringify(name)
					} authorityKeyIdSha256=${
						authorityHash ?? "unavailable"
					} leafSha256=${signer.fingerprint256}`,
				);
			}
			return refused("IMDS certificate issuer", "attestation-issuer-unpinned");
		}
		let issuerPath = join(directory, "issuer.pem");
		let rootsPath = join(directory, "roots.pem");
		await Promise.all([
			writeFile(issuerPath, issuer.toString()),
			writeFile(rootsPath, chain.roots.map(root => root.toString().trimEnd()).join("\n") + "\n"),
		]);
		let verified = await Bun.spawn([
			openssl,
			"verify",
			"-purpose",
			"sslserver",
			"-untrusted",
			issuerPath,
			"-CAfile",
			rootsPath,
			"-no-CApath",
			"-no-CAstore",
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
