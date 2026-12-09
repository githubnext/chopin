import { isIP, isIPv6 } from "node:net";

/** What the operator chose for the sandbox, saved with the rest of `chopin connect`'s settings. */
export type SandboxSettings = {
	/** Hosts agents may reach beyond the built-in list (`host`, `*.host` or `host:port`). */
	hosts?: string[];
};

/**
 * The hosts every sandboxed run may reach, grouped by what needs them. Every entry is a fixed
 * public service: a package registry, a toolchain download, documentation or a model provider.
 * None is general-purpose storage a stranger can write to and read back (`storage.googleapis.com`,
 * `*.blob.core.windows.net`, `s3.amazonaws.com`, `gist.githubusercontent.com`, a paste site), and
 * no `*.` entry covers such a service, since those are where an injected instruction would send
 * what an agent read. The registries and GitHub still accept writes from whoever holds a token,
 * which is why a run's own tokens stay limited to what Chopin's work needs. Sources: GitHub
 * Agentic Workflows' ecosystem lists (github/gh-aw, pkg/workflow/data/ecosystem_domains.json),
 * Claude Code on the web's Trusted list and Codex's "common dependencies" preset.
 */
export const HOST_GROUPS = {
	github: [
		"github.com",
		"api.github.com",
		"codeload.github.com",
		"objects.githubusercontent.com",
		"raw.githubusercontent.com",
		"release-assets.githubusercontent.com",
		"github-releases.githubusercontent.com",
		"lfs.github.com",
	],
	models: [
		"api.anthropic.com",
		"api.openai.com",
		"chatgpt.com",
		"auth.openai.com",
		"generativelanguage.googleapis.com",
		"oauth2.googleapis.com",
		"*.githubcopilot.com",
		"copilot-proxy.githubusercontent.com",
		"openrouter.ai",
		"*.openai.azure.com",
	],
	/** Certificate revocation and AIA endpoints, which proxy-aware clients reach while verifying TLS chains. */
	certificates: [
		"ocsp.digicert.com",
		"crl3.digicert.com",
		"crl4.digicert.com",
		"cacerts.digicert.com:80",
		"ocsp.sectigo.com",
		"crl.sectigo.com",
		"crt.sectigo.com:80",
		"ocsp.usertrust.com",
		"crl.usertrust.com",
		"ocsp.globalsign.com",
		"ocsp2.globalsign.com:80",
		"crl.globalsign.com",
		"secure.globalsign.com:80",
		"ocsp.ssl.com",
		"crls.ssl.com",
		"ocsp.identrust.com",
		"crl.identrust.com",
		"oneocsp.microsoft.com",
		"crl2.microsoft.com:80",
		"caissuers.microsoft.com:80",
		"c.pki.goog:80",
		"i.pki.goog:80",
		"x1.c.lencr.org",
		"x1.i.lencr.org:80",
		"x2.c.lencr.org:80",
		"x2.i.lencr.org:80",
		"ye.c.lencr.org:80",
		"ye.i.lencr.org:80",
		"ye1.c.lencr.org:80",
		"ye1.i.lencr.org:80",
		"yr.c.lencr.org:80",
		"yr.i.lencr.org:80",
		"yr2.c.lencr.org:80",
		"yr2.i.lencr.org:80",
		"ocsp.r2m04.amazontrust.com:80",
		"crl.r2m04.amazontrust.com:80",
		"crt.r2m04.amazontrust.com:80",
		"ocsp.rootca1.amazontrust.com:80",
		"crl.rootca1.amazontrust.com:80",
		"crt.rootca1.amazontrust.com:80",
		"ocsp.rootg2.amazontrust.com:80",
		"crl.rootg2.amazontrust.com:80",
		"crt.rootg2.amazontrust.com:80",
	],
	javascript: [
		"registry.npmjs.org",
		"registry.npmjs.com",
		"registry.yarnpkg.com",
		"repo.yarnpkg.com",
		"get.pnpm.io",
		"jsr.io",
		"nodejs.org",
		"bun.sh",
		"deno.land",
		"dl.deno.land",
	],
	python: [
		"pypi.org",
		"pypi.python.org",
		"files.pythonhosted.org",
		"bootstrap.pypa.io",
		"astral.sh",
		"conda.anaconda.org",
		"repo.anaconda.com",
	],
	rust: [
		"crates.io",
		"index.crates.io",
		"static.crates.io",
		"static.rust-lang.org",
		"sh.rustup.rs",
		"docs.rs",
	],
	go: ["proxy.golang.org", "sum.golang.org", "go.dev", "golang.org", "pkg.go.dev", "dl.google.com"],
	jvm: [
		"repo.maven.apache.org",
		"repo1.maven.org",
		"central.sonatype.com",
		"maven.google.com",
		"plugins.gradle.org",
		"plugins-artifacts.gradle.org",
		"services.gradle.org",
		"downloads.gradle.org",
		"downloads.gradle-dn.com",
		"repo.gradle.org",
		"dlcdn.apache.org",
		"archive.apache.org",
		"api.adoptium.net",
		"api.foojay.io",
		"cdn.azul.com",
		"download.java.net",
		"jdk.java.net",
		"download.jetbrains.com",
		"repo.scala-sbt.org",
		"repo.clojars.org",
	],
	dotnet: [
		"dot.net",
		"dotnet.microsoft.com",
		"builds.dotnet.microsoft.com",
		"ci.dot.net",
		"nuget.org",
		"api.nuget.org",
		"globalcdn.nuget.org",
		"dist.nuget.org",
	],
	ruby: ["rubygems.org", "index.rubygems.org", "api.rubygems.org", "cache.ruby-lang.org"],
	php: ["packagist.org", "repo.packagist.org", "getcomposer.org"],
	perl: ["cpan.org", "www.cpan.org", "metacpan.org", "cpan.metacpan.org", "fastapi.metacpan.org"],
	lua: ["luarocks.org"],
	haskell: ["hackage.haskell.org", "downloads.haskell.org", "get-ghcup.haskell.org"],
	ocaml: ["opam.ocaml.org", "ocaml.org"],
	elixir: ["hex.pm", "repo.hex.pm", "builds.hex.pm", "cdn.hex.pm"],
	swift: ["download.swift.org", "swift.org", "cdn.cocoapods.org"],
	dart: ["pub.dev", "pub.dartlang.org"],
	julia: ["pkg.julialang.org", "*.pkg.julialang.org", "julialang-s3.julialang.org"],
	r: ["cloud.r-project.org", "cran.r-project.org"],
	zig: ["ziglang.org"],
	"c-cpp": ["center2.conan.io"],
	bazel: ["releases.bazel.build", "bcr.bazel.build", "mirror.bazel.build"],
	nix: ["cache.nixos.org", "channels.nixos.org"],
} as const satisfies Record<string, readonly string[]>;

/** The built-in hosts, every group's together. */
export const BUILT_IN_HOST_LIST: readonly string[] = [
	...new Set(Object.values(HOST_GROUPS).flat()),
];

/** The ports an entry without its own port allows: HTTPS, and HTTP for the registries that use it. */
const WEB_PORTS = new Set([80, 443]);

/**
 * Every host a sandboxed run may reach: Chopin's own origin (with its port), the built-in groups
 * above, and `extra` from the owner's configuration.
 */
export function allowedHosts(server: string, extra: readonly string[] = []): string[] {
	let url = new URL(server);
	let port = url.port || (url.protocol === "https:" ? "443" : "80");
	let host = url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : url.hostname;
	let origin = host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`;
	return [...new Set([origin, ...BUILT_IN_HOST_LIST, ...extra])];
}

/** An entry as the proxy matches it: a host or `*.` suffix and the one port it is limited to. */
function parseEntry(entry: string) {
	let match = entry.trim().toLowerCase().match(/^(\[[0-9a-f:]+\]|[^:]+)(?::(\d{1,5}))?$/);
	if (!match) return undefined;
	let host = match[1]!.replace(/^\[|\]$/g, "");
	return { host, port: match[2] === undefined ? undefined : Number(match[2]) };
}

const BUILT_IN_HOSTS = new Set(BUILT_IN_HOST_LIST);

/**
 * Whether an entry is one the owner chose: Chopin's own origin or a host added with
 * `--sandbox-host`, which may be on a private network, as a self-hosted server or a corporate
 * registry is. The built-in names are public services, so a name of theirs that leads to a
 * private address has been pointed there.
 */
export function ownerEntry(entry: string) {
	return !BUILT_IN_HOSTS.has(entry.trim().toLowerCase());
}

/** The entries of `hosts` that allow a connection to `host` on `port`. */
export function matchingEntries(
	hosts: readonly string[],
	host: string,
	port: number,
): string[] {
	let name = host.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
	return hosts.filter(entry => {
		let parsed = parseEntry(entry);
		if (!parsed) return false;
		if (parsed.port === undefined ? !WEB_PORTS.has(port) : parsed.port !== port) {
			return false;
		}
		return parsed.host.startsWith("*.")
			? name.endsWith(parsed.host.slice(1)) && name.length > parsed.host.length - 1
			: name === parsed.host;
	});
}

/**
 * The name a sandbox reaches the host's own loopback by, as a container reaches its host by
 * `host.docker.internal`: its image's `/etc/hosts` gives it the gateway's address, and the proxy
 * takes it to the host's loopback on a port a loopback entry of its list allows (see `loopbackEntry`),
 * and refuses every other.
 */
export const HOST_NAME = "host.chopin.internal";

/**
 * The address or name `host` stands for as a URL's host, as browsers, Node and curl read one: the
 * forms of IPv4 an address may be written in (`2130706433`, `0x7f.1`, `127.1`, `0177.0.0.1`) are
 * dotted decimal, an IPv6 address is in brackets in its shortest form (`[0:0::1]` is `[::1]`,
 * `[::ffff:127.0.0.1]` is `[::ffff:7f00:1]`), and a name is in lowercase without its trailing dots.
 * Undefined for what is no host.
 */
export function hostAddress(host: string): string | undefined {
	let bare = host.replace(/^\[(.*)\]$/, "$1").replace(/\.+$/, "");
	try {
		return new URL(`http://${bare.includes(":") ? `[${bare}]` : bare}/`).hostname;
	} catch {
		return undefined;
	}
}

/**
 * Whether `host`, written in any form `hostAddress` reads, is the loopback of the machine it is said
 * on: `localhost` or a name under it, an address of 127.0.0.0/8 or `::1`, one of them mapped into
 * IPv6, or the unspecified address (`0.0.0.0`, `::`), which connects there too. In a sandbox, that
 * is its own.
 */
export function loopbackName(host: string) {
	let address = hostAddress(host);
	if (address === undefined) return false;
	if (address === "localhost" || address.endsWith(".localhost")) return true;
	let six = /^\[(.*)\]$/.exec(address)?.[1];
	if (six === undefined) {
		return address.startsWith("127.") && isIP(address) === 4 || address === "0.0.0.0";
	}
	if (six === "::1" || six === "::") return true;
	let mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(six);
	if (!mapped) return false;
	let [high, low] = [parseInt(mapped[1]!, 16), parseInt(mapped[2]!, 16)];
	return high >> 8 === 127 || high === 0 && low === 0;
}

/**
 * The entry of `hosts` that allows a connection to the host's own loopback on `port`, if one does:
 * one naming {@link HOST_NAME} (an owner's `host.chopin.internal:5432`, the machine's database
 * there), or one the connector made naming the loopback itself (the AI relay, a Chopin origin
 * there).
 */
export function loopbackEntry(hosts: readonly string[], port: number): string | undefined {
	return hosts.find(entry => {
		let parsed = parseEntry(entry);
		return !!parsed && !parsed.host.startsWith("*.")
			&& (parsed.host === HOST_NAME || loopbackName(parsed.host))
			&& matchingEntries([entry], parsed.host, port).length > 0;
	});
}

/**
 * Where a connection a loopback entry allows goes on the host: the address it names, or for one
 * naming {@link HOST_NAME}, 127.0.0.1.
 */
export function loopbackTarget(entry: string) {
	let host = parseEntry(entry)?.host;
	return host === undefined || host === HOST_NAME ? "127.0.0.1" : host;
}

/** The first entry of `hosts` that allows a connection to `host` on `port`, if one does. */
export function matchingEntry(
	hosts: readonly string[],
	host: string,
	port: number,
): string | undefined {
	return matchingEntries(hosts, host, port)[0];
}

/**
 * An entry the operator may add: `host`, `*.host` or `host:port`, with no scheme or path, and naming
 * no loopback in any form (see `loopbackName`), which in a sandbox is its own: the host's loopback is
 * {@link HOST_NAME}, as `host.chopin.internal:<port>`.
 */
export function validHostEntry(entry: string) {
	return /^(\*\.)?[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:\d{1,5})?$/i.test(entry)
		&& !/^\*\.[^.]*$/.test(entry)
		&& !loopbackName(entry.replace(/^\*\./, "").replace(/:\d+$/, ""));
}

/**
 * An entry the connector allows as it runs, as its database's `host:port`: one an owner may add,
 * or an IPv6 address in brackets, as a URL writes it, that is no loopback address; any port is 1 to
 * 65535.
 */
export function validAllowedEntry(entry: string) {
	let match = entry.match(/^(?:\[([0-9a-f:]+)\]|([^:[\]]+))(?::(\d{1,5}))?$/i);
	if (!match) return false;
	let [, address, name, port] = match;
	if (port !== undefined && (Number(port) < 1 || Number(port) > 65_535)) return false;
	return address === undefined ? validHostEntry(name!) : isIPv6(address) && !loopbackName(address);
}

/**
 * The entry the proxy's list takes for `entry`, a `host:port` the connector allows as it runs (the
 * machine's database): one on this machine's loopback by the address it names (see `hostAddress`),
 * which a guest reaches only as {@link HOST_NAME} (see `loopbackEntry`), so a database on `::1`
 * stays there; any other when `validAllowedEntry` takes it; else none.
 */
export function allowedEntry(entry: string): string | undefined {
	let parts = /^(\[[^\]]*\]|[^:]*)(?::(\d{1,5}))?$/.exec(entry);
	if (parts && loopbackName(parts[1]!)) {
		let address = hostAddress(parts[1]!);
		let port = parts[2];
		if (!address || port !== undefined && (Number(port) < 1 || Number(port) > 65_535)) {
			return undefined;
		}
		return port === undefined ? address : `${address}:${port}`;
	}
	return validAllowedEntry(entry) ? entry : undefined;
}
