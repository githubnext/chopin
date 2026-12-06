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

/** The private keys of a test chain's root, issuing CA and leaf, as PEM. */
export type ImdsKeys = { ca: string; issuer: string; leaf: string };

/**
 * Keys for `imdsFixture` to share between the chains of one test that only needs their names or
 * extensions to differ: making an RSA key is most of what a chain costs.
 */
export function imdsKeys(): ImdsKeys {
	return { ca: rsaKey(), issuer: rsaKey(), leaf: rsaKey() };
}

/** A new RSA-2048 private key, as PEM. */
function rsaKey() {
	let result = Bun.spawnSync({
		cmd: ["openssl", "genpkey", "-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:2048"],
	});
	if (!result.success) throw new Error(result.stderr.toString());
	return result.stdout.toString();
}

export function imdsFixture(
	dns: string | null = "test.metadata.azure.com",
	selfSigned = false,
	expired = false,
	/** The chain's keys; new ones unless given. */
	keys?: ImdsKeys,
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
	/** `-newkey`, or the given key: it is written where `-keyout` would have put a new one. */
	let key = (name: keyof ImdsKeys) => {
		if (!keys) return ["-newkey", "rsa:2048", "-keyout", `${name}.key`];
		writeFileSync(join(cwd, `${name}.key`), keys[name], { mode: 0o600 });
		return ["-key", `${name}.key`];
	};
	try {
		openssl([
			"req",
			"-x509",
			...key("ca"),
			"-noenc",
			"-subj",
			"/CN=Test root",
			"-days",
			"1",
			"-out",
			"ca.pem",
		]);
		openssl([
			"req",
			"-new",
			...key("issuer"),
			"-noenc",
			"-subj",
			"/CN=Test issuing CA",
			"-addext",
			"basicConstraints=critical,CA:true,pathlen:0",
			"-addext",
			"keyUsage=critical,keyCertSign,cRLSign",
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
			...key("leaf"),
			"-noenc",
			"-subj",
			"/CN=metadata.azure.com",
			...(dns === null ? [] : ["-addext", `subjectAltName=DNS:${dns}`]),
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
