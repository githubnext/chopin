import { X509Certificate } from "node:crypto";
import { appendFile } from "node:fs/promises";
import { microsoftImdsTrust } from "../apps/server/src/experiments/pool-imds";

const AZURE =
	"https://learn.microsoft.com/en-us/azure/security/fundamentals/azure-certificate-authority-details";
const PKI = "https://www.microsoft.com/pkiops/docs/repository.htm";
type Published = { name: string; url: string; thumbprint: string };

function rows(html: string, family: RegExp, source: string, selfSigned = false): Published[] {
	let found = new Map<string, Published>();
	for (let match of html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
		let tableRow = match[1]!;
		let text = tableRow.replace(/<[^>]+>/g, " ").replaceAll("&nbsp;", " ").replace(/\s+/g, " ");
		let name = family.exec(text)?.[0];
		if (!name) continue;
		let url = text.match(/https?:\/\/[^\s]+\.crt(?=\s|$)/i)?.[0]
			?? tableRow.match(/href="(https?:\/\/[^"<>]+\.crt)"/i)?.[1];
		let thumbprint = text.match(/\b[0-9a-f]{40}\b/i)?.[0]?.toUpperCase();
		if (!url || !thumbprint) {
			throw new Error(`${source}: missing certificate URL or thumbprint for ${name}`);
		}
		let parsed = new URL(url);
		if (
			!["www.microsoft.com", "caissuers.microsoft.com"].includes(parsed.hostname)
			|| !parsed.pathname.startsWith("/pkiops/certs/") || parsed.username || parsed.password
			|| parsed.search || parsed.hash || parsed.port
		) {
			throw new Error(`${source}: unexpected certificate URL for ${name}`);
		}
		if (selfSigned && decodeURIComponent(parsed.pathname).toLowerCase().includes("xsign")) continue;
		parsed.protocol = "https:";
		parsed.hostname = "www.microsoft.com";
		let older = found.get(name);
		if (older && older.thumbprint !== thumbprint) {
			throw new Error(`${source}: conflicting certificates for ${name}`);
		}
		found.set(name, { name, url: parsed.href, thumbprint });
	}
	if (!found.size) {
		throw new Error(`${source}: couldn't read the Microsoft TLS G2 certificate rows`);
	}
	return [...found.values()];
}

export function imdsIssuers(html: string): Published[] {
	return rows(
		html,
		/Microsoft TLS G2 (?:RSA|ECC) CA OCSP \d+\b/,
		"Azure Certificate Authority details",
	);
}

export function imdsRoots(html: string): Published[] {
	let roots = rows(html, /Microsoft TLS (?:RSA|ECC) Root G2\b/, "Microsoft PKI repository", true);
	if (roots.length !== 2) {
		throw new Error("Microsoft PKI repository: expected both self-signed Microsoft TLS G2 roots");
	}
	return roots;
}

/** Microsoft's published certificates differ from the pinned ones: each difference, one line. */
export class PinDrift extends Error {
	constructor(readonly changes: string[]) {
		super(changes.join("\n"));
	}
}

const REPORTED_CHANGES = 10;
const REPORTED_CHANGE_CHARS = 300;

/**
 * What a failed check may say in public: `drift` and the differences, in certificate names and
 * fingerprints only, at most 10 of 300 characters each, on one line; or `unreadable`, in fixed words,
 * where the inventory couldn't be read or parsed, which proves no pin wrong.
 */
export function pinCheckReport(error: unknown): { kind: "drift" | "unreadable"; summary: string } {
	if (!(error instanceof PinDrift)) {
		return {
			kind: "unreadable",
			summary: "Microsoft's published certificate inventory couldn't be read or parsed.",
		};
	}
	let shown = error.changes.slice(0, REPORTED_CHANGES).map(change =>
		change.replace(/[^A-Za-z0-9 .,:;()/_+-]/g, "").slice(0, REPORTED_CHANGE_CHARS)
	);
	let more = error.changes.length - shown.length;
	return {
		kind: "drift",
		summary: shown.join("; ") + (more > 0 ? `; and ${more} more` : ""),
	};
}

export function pinChanges(
	installed: ReadonlyMap<string, string>,
	published: ReadonlyMap<string, string>,
): string[] {
	let changes: string[] = [];
	for (let [name, fingerprint] of published) {
		let local = installed.get(name);
		if (local === undefined) changes.push(`${name}: newly published (SHA-256 ${fingerprint})`);
		else if (local !== fingerprint) {
			changes.push(
				`${name}: published SHA-256 changed (pinned ${local}; Microsoft ${fingerprint})`,
			);
		}
	}
	for (let [name, fingerprint] of installed) {
		if (!published.has(name)) {
			changes.push(`${name}: no longer listed by Microsoft (pinned SHA-256 ${fingerprint})`);
		}
	}
	return changes;
}

async function fetchMicrosoft(url: string): Promise<Response> {
	let failure: unknown;
	for (let attempt = 0; attempt < 3; attempt++) {
		let response;
		try {
			response = await fetch(url, { signal: AbortSignal.timeout(15_000), redirect: "manual" });
		} catch (error) {
			failure = error;
		}
		if (response?.ok) return response;
		if (response) {
			let error = new Error(`${url}: Microsoft returned HTTP ${response.status}`);
			await response.body?.cancel();
			if (response.status !== 429 && response.status < 500) throw error;
			failure = error;
		}
		if (attempt < 2) await Bun.sleep(1_000 * (attempt + 1));
	}
	throw new Error(`${url}: certificate inventory fetch failed after three attempts`, {
		cause: failure,
	});
}

function certName(certificate: X509Certificate) {
	let name = /^CN=(.+)$/m.exec(certificate.subject)?.[1];
	if (!name) throw new Error("Microsoft certificate has no common name");
	return name;
}

async function verifyImdsPins() {
	let [azure, pki] = await Promise.all([fetchMicrosoft(AZURE), fetchMicrosoft(PKI)]);
	let published = [...imdsIssuers(await azure.text()), ...imdsRoots(await pki.text())];
	let remote = new Map<string, string>();
	for (let item of published) {
		let response = await fetchMicrosoft(item.url);
		let certificate = new X509Certificate(Buffer.from(await response.arrayBuffer()));
		if (
			certName(certificate) !== item.name
			|| certificate.fingerprint.replaceAll(":", "") !== item.thumbprint
		) {
			throw new Error(
				`Microsoft's certificate for ${item.name} doesn't match its published identity`,
			);
		}
		remote.set(item.name, certificate.fingerprint256);
	}
	let local = new Map<string, string>();
	let trust = await microsoftImdsTrust();
	for (let certificate of [...trust.issuers, ...trust.roots]) {
		local.set(certName(certificate), certificate.fingerprint256);
	}
	let changes = pinChanges(local, remote);
	if (changes.length) throw new PinDrift(changes);
	console.info(
		`Azure IMDS certificate pins match Microsoft's published inventory (${remote.size} certificates).`,
	);
}

if (import.meta.main) {
	try {
		await verifyImdsPins();
	} catch (error) {
		let message = `Azure IMDS pins: ${error instanceof Error ? error.message : String(error)}`;
		console.error(message);
		if (process.env.GITHUB_ACTIONS === "true") {
			console.error(
				`::error::${
					message.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A")
				}`,
			);
		}
		// What the reporting job may publish, through this step's outputs.
		let output = process.env.GITHUB_OUTPUT;
		if (output) {
			let { kind, summary } = pinCheckReport(error);
			await appendFile(output, `kind=${kind}\nsummary=${summary}\n`);
		}
		process.exitCode = 1;
	}
}
