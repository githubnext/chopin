import { expect, test } from "bun:test";
import {
	allowedEntry,
	allowedHosts,
	BUILT_IN_HOST_LIST,
	HOST_GROUPS,
	loopbackName,
	matchingEntry,
	ownerEntry,
	validAllowedEntry,
	validHostEntry,
} from "./sandbox-policy";

/** The loopback, in every form a URL's host may write it, which in a sandbox is its own. */
const LOOPBACKS = [
	"localhost",
	"LocalHost.",
	"localhost..",
	"app.localhost",
	"127.0.0.1",
	"127.1",
	"127.0.0.1.",
	"2130706433",
	"0177.0.0.1",
	"0x7f.1",
	"0x7F000001",
	"%31%32%37.0.0.1",
	"0",
	"0.0.0.0",
	"[::1]",
	"::1",
	"[0:0:0:0:0:0:0:1]",
	"[0000::0001]",
	"[::]",
	"[::0]",
	"[::ffff:127.0.0.1]",
	"[::ffff:7f00:1]",
	"[::ffff:7f12:3456]",
	"[::ffff:0:0]",
];

test("the proxy lets a run reach Chopin, GitHub, the model providers and every common language's registries", () => {
	let hosts = allowedHosts("https://chopin.example.com");
	for (
		let [host, port] of [
			["chopin.example.com", 443],
			["github.com", 443],
			["api.github.com", 443],
			["codeload.github.com", 443],
			["objects.githubusercontent.com", 443],
			["raw.githubusercontent.com", 443],
			["api.anthropic.com", 443],
			["api.openai.com", 443],
			["registry.npmjs.org", 443],
			["pypi.org", 443],
			["files.pythonhosted.org", 443],
			["crates.io", 443],
			["static.crates.io", 443],
			["api.individual.githubcopilot.com", 443],
			["release-assets.githubusercontent.com", 443],
			["static.rust-lang.org", 443],
			["sh.rustup.rs", 443],
			["opam.ocaml.org", 443],
			["builds.dotnet.microsoft.com", 443],
			["api.nuget.org", 443],
			["proxy.golang.org", 443],
			["repo.maven.apache.org", 443],
			["plugins.gradle.org", 443],
			["rubygems.org", 443],
			["repo.packagist.org", 443],
			["hackage.haskell.org", 443],
			["repo.hex.pm", 443],
			["download.swift.org", 443],
			["pub.dev", 443],
			["pkg.julialang.org", 443],
			["center2.conan.io", 443],
			["globalcdn.nuget.org", 443],
			["jsr.io", 443],
			["conda.anaconda.org", 443],
		] as const
	) {
		expect(matchingEntry(hosts, host, port)).toBeDefined();
	}
});

test("every built-in host is a valid entry, and no group is empty", () => {
	for (let [group, hosts] of Object.entries(HOST_GROUPS)) {
		expect(hosts.length).toBeGreaterThan(0);
		for (let host of hosts) {
			expect({ group, host, valid: validHostEntry(host) }).toEqual({ group, host, valid: true });
		}
	}
});

test("no built-in host is storage a stranger can write to and read back", () => {
	let hosts = allowedHosts("https://chopin.example.com");
	for (
		let [host, port] of [
			["storage.googleapis.com", 443],
			["attacker.blob.core.windows.net", 443],
			["s3.amazonaws.com", 443],
			["attacker.s3.amazonaws.com", 443],
			["gist.githubusercontent.com", 443],
			["gist.github.com", 443],
			["user-images.githubusercontent.com", 443],
			["pastebin.com", 443],
			["attacker.github.io", 443],
			["httpbin.org", 443],
			["webhook.site", 443],
			["attacker.cloudfront.net", 443],
			["attacker.workers.dev", 443],
			["attacker.ngrok.io", 443],
		] as const
	) {
		expect({ host, entry: matchingEntry(hosts, host, port) }).toEqual({ host, entry: undefined });
	}
	for (let entry of BUILT_IN_HOST_LIST) {
		expect(entry).not.toMatch(
			/^\*\.(githubusercontent\.com|github\.io|blob\.core\.windows\.net|googleapis\.com|amazonaws\.com|cloudfront\.net|azureedge\.net|workers\.dev|vercel\.app|netlify\.app)$/,
		);
	}
});

test("a host that isn't listed, or a port its entry doesn't allow, is refused", () => {
	let hosts = allowedHosts("https://chopin.example.com");
	expect(matchingEntry(hosts, "example.org", 443)).toBeUndefined();
	expect(matchingEntry(hosts, "evilgithub.com", 443)).toBeUndefined();
	expect(matchingEntry(hosts, "github.com.evil.test", 443)).toBeUndefined();
	// Web hosts take HTTPS and HTTP only; Chopin's own origin takes its own port only.
	expect(matchingEntry(hosts, "github.com", 22)).toBeUndefined();
	expect(matchingEntry(hosts, "chopin.example.com", 8443)).toBeUndefined();
	// A wildcard names subdomains, not the bare domain.
	expect(matchingEntry(["*.example.com"], "example.com", 443)).toBeUndefined();
	expect(matchingEntry(["*.example.com"], "a.example.com", 443)).toBe("*.example.com");
});

test("Chopin's origin carries its port, a loopback one included, and the owner's hosts are added", () => {
	let hosts = allowedHosts("http://127.0.0.1:8788", ["store.example.com:8443", "*.corp.test"]);
	expect(matchingEntry(hosts, "127.0.0.1", 8788)).toBe("127.0.0.1:8788");
	expect(matchingEntry(hosts, "127.0.0.1", 9000)).toBeUndefined();
	expect(matchingEntry(hosts, "store.example.com", 8443)).toBe("store.example.com:8443");
	expect(matchingEntry(hosts, "build.corp.test", 443)).toBe("*.corp.test");
	// What the owner chose may be on a private network; a built-in name may not.
	for (let entry of ["127.0.0.1:8788", "localhost:8788", "store.example.com:8443", "*.corp.test"]) {
		expect(ownerEntry(entry), entry).toBe(true);
	}
	for (let entry of ["github.com", "api.github.com", "*.githubcopilot.com", "registry.npmjs.org"]) {
		expect(ownerEntry(entry), entry).toBe(false);
	}
});

test("the loopback is told in every form a URL's host may write it, and nothing else is", () => {
	for (let host of LOOPBACKS) expect(loopbackName(host), host).toBe(true);
	for (
		let host of [
			"host.chopin.internal",
			"10.0.0.1",
			"128.0.0.1",
			"126.255.255.255",
			"1.0.0.0",
			"localhost.example.com",
			"localhostx",
			"[::2]",
			"[::ffff:8000:1]",
			"[::ffff:1:0]",
			"[::7f00:1]",
			"[1::1]",
			"github.com",
			"",
			"[",
			"a:b",
		]
	) {
		expect(loopbackName(host), host).toBe(false);
	}
});

test("a host the owner adds is a name, a *. name or a name with a port, and nothing else", () => {
	for (
		let good of [
			"example.com",
			"*.example.com",
			"example.com:8443",
			"a-b.c1.io",
			"host.chopin.internal:5432",
		]
	) {
		expect(validHostEntry(good)).toBe(true);
	}
	// The loopback in a sandbox is its own: the host's is host.chopin.internal.
	for (let loopback of LOOPBACKS.filter(host => !/[[\]:%]/.test(host))) {
		for (let entry of [loopback, `${loopback}:5432`]) {
			expect(validHostEntry(entry), entry).toBe(false);
		}
	}
	expect(validHostEntry("*.localhost")).toBe(false);
	for (
		let bad of [
			"https://example.com",
			"example.com/path",
			"*.com",
			"*",
			"",
			"a b",
			"-x.com",
			"x.com:",
		]
	) {
		expect(validHostEntry(bad)).toBe(false);
	}
});

test("a host the connector allows as it runs may also be an IPv6 address in brackets, on a real port", () => {
	for (
		let good of [
			"db.example.com:5432",
			"10.0.0.5:5432",
			"[2001:db8::1]:5432",
			"host.chopin.internal:5432",
		]
	) {
		expect(validAllowedEntry(good), good).toBe(true);
	}
	for (
		let loopback of [
			"[::1]:65535",
			"[::1]",
			"[0:0::1]:5432",
			"[::ffff:7f00:1]:5432",
			"127.0.0.1:5432",
			"localhost:5432",
			"2130706433:5432",
		]
	) {
		expect(validAllowedEntry(loopback), loopback).toBe(false);
	}
	for (
		let bad of [
			"[2001:db8::1:5432",
			"[db.example.com]:5432",
			"[1:2:3:4:5:6:7:8:9]:5432",
			"2001:db8::1:5432",
			"[::1]:0",
			"[::1]:65536",
			"db.example.com:99999",
			"https://db.example.com:5432",
		]
	) {
		expect(validAllowedEntry(bad), bad).toBe(false);
	}
});

test("a database the connector allows on this machine's loopback keeps the address it names, which a sandbox reaches only by the host's name", () => {
	expect(allowedEntry("[::1]:5432")).toBe("[::1]:5432");
	expect(allowedEntry("[0:0::1]:5432")).toBe("[::1]:5432");
	expect(allowedEntry("2130706433:5432")).toBe("127.0.0.1:5432");
	expect(allowedEntry("localhost:8872")).toBe("localhost:8872");
	expect(allowedEntry("db.example.com:5432")).toBe("db.example.com:5432");
	for (
		let bad of ["[::1]:0", "[::1]:65536", "https://db.example.com:5432", "[db.example.com]:5432"]
	) {
		expect(allowedEntry(bad), bad).toBeUndefined();
	}
});

test("certificate revocation and AIA entries are exact public CA hosts, port-scoped where HTTP-only, without retired or broad hosts", () => {
	let hosts = allowedHosts("https://chopin.example.com");
	for (let entry of HOST_GROUPS.certificates) {
		expect(entry.startsWith("*."), entry).toBe(false);
		expect(ownerEntry(entry), entry).toBe(false);
	}
	for (
		let host of [
			"c.pki.goog",
			"i.pki.goog",
			"crt.sectigo.com",
			"ocsp2.globalsign.com",
			"secure.globalsign.com",
			"crl2.microsoft.com",
			"caissuers.microsoft.com",
			"cacerts.digicert.com",
			"ye1.c.lencr.org",
			"ye1.i.lencr.org",
			"yr2.c.lencr.org",
			"yr2.i.lencr.org",
			"x2.c.lencr.org",
			"ocsp.r2m04.amazontrust.com",
			"crl.r2m04.amazontrust.com",
			"crt.r2m04.amazontrust.com",
			"ocsp.rootca1.amazontrust.com",
			"crl.rootca1.amazontrust.com",
			"ocsp.rootg2.amazontrust.com",
			"crl.rootg2.amazontrust.com",
		]
	) {
		expect(matchingEntry(hosts, host, 80), `${host}:80`).toBe(`${host}:80`);
		expect(matchingEntry(hosts, host, 443), `${host}:443`).toBeUndefined();
	}
	for (let retiredOrBroad of ["r10.o.lencr.org", "r11.o.lencr.org", "www.microsoft.com"]) {
		for (let port of [80, 443]) {
			expect(matchingEntry(hosts, retiredOrBroad, port), `${retiredOrBroad}:${port}`)
				.toBeUndefined();
		}
	}
});
