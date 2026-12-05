import { X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ImdsVerifier, verifyImdsDocument } from "./pool-imds";

export const azureSubscription = "11111111-2222-3333-4444-555555555555";
export const azureVm = "02aab8a4-74ef-476e-8182-f6d2ba4166a6";

function utc(date: Date) {
	let iso = date.toISOString();
	return `${iso.slice(5, 7)}/${iso.slice(8, 10)}/${iso.slice(2, 4)} ${iso.slice(11, 19)} -0000`;
}

export function imdsFixture(
	dns: string | null = "test.metadata.azure.com",
	selfSigned = false,
	expired = false,
) {
	let cwd = mkdtempSync(join(tmpdir(), "chopin-imds-test-"));
	let openssl = (args: string[], stdin?: string) => {
		let result = Bun.spawnSync({
			cmd: ["openssl", ...args],
			cwd,
			stdin: stdin === undefined ? undefined : Buffer.from(stdin),
		});
		if (!result.success) throw new Error(result.stderr.toString());
		return result.stdout;
	};
	try {
		openssl([
			"req",
			"-x509",
			"-newkey",
			"rsa:2048",
			"-noenc",
			"-subj",
			"/CN=Test root",
			"-days",
			"1",
			"-keyout",
			"ca.key",
			"-out",
			"ca.pem",
		]);
		openssl([
			"req",
			"-new",
			"-newkey",
			"rsa:2048",
			"-noenc",
			"-subj",
			"/CN=Test issuing CA",
			"-addext",
			"basicConstraints=critical,CA:true,pathlen:0",
			"-addext",
			"keyUsage=critical,keyCertSign,cRLSign",
			"-keyout",
			"issuer.key",
			"-out",
			"issuer.csr",
		]);
		if (expired) {
			writeFileSync(join(cwd, "index"), "");
			writeFileSync(join(cwd, "serial"), "01\n");
			writeFileSync(
				join(cwd, "ca.cnf"),
				"[ca]\ndefault_ca=test\n[test]\ndatabase=index\nserial=serial\nnew_certs_dir=.\ndefault_md=sha256\npolicy=subjects\ncopy_extensions=copy\n[subjects]\ncommonName=supplied\n",
			);
			openssl([
				"ca",
				"-batch",
				"-config",
				"ca.cnf",
				"-cert",
				"ca.pem",
				"-keyfile",
				"ca.key",
				"-in",
				"issuer.csr",
				"-startdate",
				"20000101000000Z",
				"-enddate",
				"20000102000000Z",
				"-out",
				"issuer.pem",
				"-notext",
			]);
		} else {
			openssl([
				"x509",
				"-req",
				"-in",
				"issuer.csr",
				"-CA",
				"ca.pem",
				"-CAkey",
				"ca.key",
				"-copy_extensions",
				"copy",
				"-out",
				"issuer.pem",
				"-days",
				"1",
			]);
		}
		openssl([
			"req",
			"-new",
			"-newkey",
			"rsa:2048",
			"-noenc",
			"-subj",
			"/CN=metadata.azure.com",
			...(dns === null ? [] : ["-addext", `subjectAltName=DNS:${dns}`]),
			"-keyout",
			"leaf.key",
			"-out",
			"leaf.csr",
		]);
		openssl([
			"x509",
			"-req",
			"-in",
			"leaf.csr",
			...(selfSigned ? ["-signkey", "leaf.key"] : ["-CA", "issuer.pem", "-CAkey", "issuer.key"]),
			"-copy_extensions",
			"copy",
			"-out",
			"leaf.pem",
			"-days",
			"1",
		]);
		let caFile = join(cwd, "ca.pem");
		let trust = {
			roots: [new X509Certificate(readFileSync(caFile))],
			issuers: [new X509Certificate(readFileSync(join(cwd, "issuer.pem")))],
		};
		let verify: ImdsVerifier = response =>
			verifyImdsDocument(response, Bun.which("openssl")!, trust);
		return {
			caFile,
			trust,
			verify,
			document(nonce: string, now: Date, fields: Record<string, unknown> = {}) {
				let content = JSON.stringify({
					nonce,
					vmId: azureVm,
					subscriptionId: azureSubscription,
					timeStamp: {
						createdOn: utc(now),
						expiresOn: utc(new Date(now.getTime() + 60_000)),
					},
					...fields,
				});
				let der = openssl([
					"cms",
					"-sign",
					"-binary",
					"-nodetach",
					"-outform",
					"DER",
					"-signer",
					"leaf.pem",
					"-inkey",
					"leaf.key",
				], content);
				return { encoding: "pkcs7" as const, signature: der.toString("base64") };
			},
			close: () => rmSync(cwd, { recursive: true, force: true }),
		};
	} catch (error) {
		rmSync(cwd, { recursive: true, force: true });
		throw error;
	}
}
