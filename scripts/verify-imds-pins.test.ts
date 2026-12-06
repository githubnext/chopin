import { expect, test } from "bun:test";
import { imdsIssuers, imdsRoots, pinChanges, pinCheckReport, PinDrift } from "./verify-imds-pins";

const rsa = "Microsoft TLS G2 RSA CA OCSP 02";
const ecc = "Microsoft TLS G2 ECC CA OCSP 02";

test("distinguishes added, removed, and replaced pins", () => {
	let published = new Map([
		[rsa, "new"],
		[ecc, "same"],
		["Microsoft TLS G2 RSA CA OCSP 04", "added"],
	]);
	let installed = new Map([[rsa, "old"], [ecc, "same"], [
		"Microsoft TLS G2 RSA CA OCSP 06",
		"removed",
	]]);
	expect(pinChanges(installed, published)).toEqual([
		`${rsa}: published SHA-256 changed (pinned old; Microsoft new)`,
		"Microsoft TLS G2 RSA CA OCSP 04: newly published (SHA-256 added)",
		"Microsoft TLS G2 RSA CA OCSP 06: no longer listed by Microsoft (pinned SHA-256 removed)",
	]);
	expect(pinChanges(published, published)).toEqual([]);
});

test("reads issuing rows and ignores cross-signed roots", () => {
	let stamp = "A".repeat(40);
	let row = (name: string, url: string) =>
		`<tr><td>${name}</td><td><a href="${url}">crt</a></td><td>${stamp}</td></tr>`;
	let base = "https://www.microsoft.com/pkiops/certs/";
	let issuing = row(rsa, `${base}rsa-02.crt`);
	expect(imdsIssuers(issuing)).toEqual([{
		name: rsa,
		url: `${base}rsa-02.crt`,
		thumbprint: stamp,
	}]);
	let rsaRoot = "Microsoft TLS RSA Root G2";
	let eccRoot = "Microsoft TLS ECC Root G2";
	expect(
		imdsRoots(
			row(rsaRoot, `${base}rsa-root.crt`) + row(eccRoot, `${base}ecc-root.crt`)
				+ row(rsaRoot, `${base}rsa-root-xsign.crt`),
		)
			.map(root => root.url),
	).toEqual([`${base}rsa-root.crt`, `${base}ecc-root.crt`]);
	expect(() => imdsIssuers(issuing + `<tr><td>${ecc}</td></tr>`)).toThrow(ecc);
	expect(() => imdsIssuers(row(rsa, "https://example.test/cert.crt"))).toThrow(
		"unexpected certificate URL",
	);
});

test("an unreadable Azure list and a missing root row fail closed", () => {
	expect(() => imdsIssuers("<html>no certificate table</html>")).toThrow(
		"Azure Certificate Authority details",
	);
	expect(() => imdsRoots("<html>no certificate table</html>")).toThrow("Microsoft PKI repository");
});

test("a failed check says in public only drift in names and fingerprints, or that it couldn't read", () => {
	let drift = pinCheckReport(
		new PinDrift([
			`${rsa}: published SHA-256 changed (pinned old; Microsoft new)`,
			"Microsoft TLS G2 ECC CA OCSP 04<script>: newly published (SHA-256 ab)\nsecond line",
		]),
	);
	expect(drift).toEqual({
		kind: "drift",
		summary: `${rsa}: published SHA-256 changed (pinned old; Microsoft new); `
			+ "Microsoft TLS G2 ECC CA OCSP 04script: newly published (SHA-256 ab)second line",
	});
	let many = pinCheckReport(
		new PinDrift(Array.from({ length: 12 }, (_, n) => `cert ${n}: ${"a".repeat(400)}`)),
	);
	expect(many.summary.split("; ")).toHaveLength(11);
	expect(many.summary.endsWith("; and 2 more")).toBe(true);
	expect(many.summary.split("; ")[0]).toHaveLength(300);
	// A read or parse failure proves no pin wrong, and its own words aren't published.
	expect(pinCheckReport(new Error("fetch failed: token=secret"))).toEqual({
		kind: "unreadable",
		summary: "Microsoft's published certificate inventory couldn't be read or parsed.",
	});
});
