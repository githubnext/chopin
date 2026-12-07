import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { checkServerIdentity } from "node:tls";

import { redirectProblem } from "./redirects";
import { TwoClockMoment } from "../two-clocks";

import type { PeerCertificate } from "node:tls";

/** The most of a document Chopin reads: the size the client ID metadata document draft recommends. */
export const DOCUMENT_MAX_BYTES = 5 * 1_024;
/** A fetch ends this long after it starts, from the DNS question to the document's last byte. */
const TIMEOUT_MS = 5_000;
/** A document is kept at most this long, whatever its headers say. */
export const FRESH_MAX_MS = 24 * 60 * 60_000;
/** How long a document whose headers say nothing about caching is kept. */
export const FRESH_DEFAULT_MS = 5 * 60_000;
/** Anyone can name a URL, so the fetches a process starts for them are bounded. */
export const FETCHES_PER_MINUTE = 60;
/**
 * At most this many DNS lookups and connections are open at once. A lookup can't be cancelled, so
 * one that outlives its fetch's deadline counts until it ends, and a connection counts until its
 * body has been read or let go of.
 */
export const OPEN_MAX = 8;
const CACHED_DOCUMENTS = 500;
/** As long as a client ID Chopin issues may grow, so a whole request fits a sign-in's cookie. */
const MAX_ID_LENGTH = 1_024;
const MAX_NAME_LENGTH = 64;
const SECRET_METHODS = new Set(["client_secret_basic", "client_secret_post", "client_secret_jwt"]);

type Block = { base: bigint; length: number };

function ipv4(address: string): bigint | undefined {
	let parts = address.split(".");
	if (parts.length !== 4) return undefined;
	let value = 0n;
	for (let part of parts) {
		if (!/^(?:0|[1-9][0-9]{0,2})$/.test(part) || Number(part) > 255) return undefined;
		value = (value << 8n) | BigInt(part);
	}
	return value;
}

function hextets(part: string): string[] {
	return part === "" ? [] : part.split(":");
}

function ipv6(address: string): bigint | undefined {
	let text = address;
	if (text.includes(".")) {
		let at = text.lastIndexOf(":");
		let embedded = at < 0 ? undefined : ipv4(text.slice(at + 1));
		if (embedded === undefined) return undefined;
		text = `${text.slice(0, at + 1)}${(embedded >> 16n).toString(16)}:${
			(embedded & 0xffffn).toString(16)
		}`;
	}
	let halves = text.split("::");
	if (halves.length > 2) return undefined;
	let left = hextets(halves[0]!);
	let right = halves.length === 2 ? hextets(halves[1]!) : [];
	let missing = 8 - left.length - right.length;
	if (halves.length === 1 ? missing !== 0 : missing < 1) return undefined;
	let value = 0n;
	for (
		let group of [...left, ...Array<string>(halves.length === 2 ? missing : 0).fill("0"), ...right]
	) {
		if (!/^[0-9a-f]{1,4}$/i.test(group)) return undefined;
		value = (value << 16n) | BigInt(Number.parseInt(group, 16));
	}
	return value;
}

function block(cidr: string): Block {
	let [address, length] = cidr.split("/") as [string, string];
	return { base: (ipv4(address) ?? ipv6(address))!, length: Number(length) };
}

function within(value: bigint, width: number, { base, length }: Block): boolean {
	let shift = BigInt(width - length);
	return value >> shift === base >> shift;
}

/**
 * IPv4 blocks Chopin never fetches from: every special-use block of RFC 6890 and IANA's registry,
 * multicast and reserved space, and the address Azure's platform services answer on.
 */
const IPV4_REFUSED = [
	"0.0.0.0/8",
	"10.0.0.0/8",
	"100.64.0.0/10",
	"127.0.0.0/8",
	"168.63.129.16/32",
	"169.254.0.0/16",
	"172.16.0.0/12",
	"192.0.0.0/24",
	"192.0.2.0/24",
	"192.31.196.0/24",
	"192.52.193.0/24",
	"192.88.99.0/24",
	"192.168.0.0/16",
	"192.175.48.0/24",
	"198.18.0.0/15",
	"198.51.100.0/24",
	"203.0.113.0/24",
	"224.0.0.0/3",
].map(block);
/** IPv6 is fetched from global unicast space only, so mapped, translated and local forms never pass. */
const IPV6_GLOBAL = block("2000::/3");
/** Special-use blocks inside it: protocol assignments (Teredo among them), documentation, 6to4. */
const IPV6_REFUSED = [
	"2001::/23",
	"2001:db8::/32",
	"2002::/16",
	"2620:4f:8000::/48",
	"3fff::/20",
].map(block);

/** Whether Chopin may fetch from `address`: a unicast address on the public internet. */
export function publicAddress(address: string): boolean {
	let four = ipv4(address);
	if (four !== undefined) return !IPV4_REFUSED.some(refused => within(four, 32, refused));
	let six = ipv6(address);
	if (six === undefined) return false;
	return within(six, 128, IPV6_GLOBAL)
		&& !IPV6_REFUSED.some(refused => within(six, 128, refused));
}

/** Whether a `client_id` names its client by the URL of a metadata document, not a registration. */
export function namesDocument(clientId: string): boolean {
	return clientId.startsWith("https://");
}

/**
 * Why Chopin won't fetch `clientId` as a client's metadata document, or undefined when it will. The
 * URL is compared as written, so it must already be in the one form a URL parser gives it.
 */
export function documentUrlProblem(clientId: string, origin: string): string | undefined {
	if (clientId.length > MAX_ID_LENGTH) return "is too long";
	let url: URL;
	try {
		url = new URL(clientId);
	} catch {
		return "isn't a URL";
	}
	if (url.protocol !== "https:") return "must use HTTPS";
	if (url.href !== clientId) {
		return "isn't in its normal form (for example, an upper-case host, a default port or a dot segment)";
	}
	if (url.username || url.password) return "has a user name or password";
	if (clientId.includes("?") || clientId.includes("#")) return "has a query or a fragment";
	if (url.port) return "names a port: Chopin fetches app descriptions from port 443 only";
	if (url.pathname === "/") return "has no path";
	if (isIP(url.hostname) || url.hostname.startsWith("[")) return "names an IP address, not a host";
	if (!url.hostname.includes(".") || url.hostname.endsWith(".")) {
		return "doesn't name a fully qualified host";
	}
	if (url.origin === new URL(origin).origin) return "is on Chopin's own address";
	return undefined;
}

/** A client's name as the consent page shows it: plain text, no control characters, and short. */
export function clientName(value: string): string {
	return value.replace(/[\p{Cc}\p{Cf}]/gu, "").trim().slice(0, MAX_NAME_LENGTH);
}

function strings(value: unknown): value is string[] {
	return Array.isArray(value) && value.every(item => typeof item === "string");
}

/** An app as its metadata document describes it: the redirect URIs listed that Chopin takes. */
export type DescribedClient = { id: string; name: string; redirectUris: string[] };

/** The client a metadata document fetched from `clientId` describes, or what is wrong with it. */
function described(clientId: string, value: unknown): DescribedClient | string {
	if (!value || typeof value !== "object" || Array.isArray(value)) return "isn't a JSON object";
	let document = value as Record<string, unknown>;
	if (document.client_id !== clientId) return "names a client_id other than its own URL";
	let name = typeof document.client_name === "string" ? clientName(document.client_name) : "";
	if (!name) return "has no client_name";
	let uris = document.redirect_uris;
	if (!strings(uris) || uris.length === 0) return "must list its redirect_uris";
	// A document is shared by every server its client uses, so it may list a redirect URI this one
	// refuses next to ones it takes; only the ones it takes can be asked for.
	let usable = [...new Set(uris.filter(uri => !redirectProblem(uri)))];
	if (usable.length === 0) return "lists no redirect URI that uses HTTPS or a loopback address";
	if ("client_secret" in document || "client_secret_expires_at" in document) {
		return "holds a client secret, which a public document can't keep";
	}
	let method = document.token_endpoint_auth_method;
	let supported = document.token_endpoint_auth_methods_supported;
	if (method !== undefined && typeof method !== "string") {
		return "has a token_endpoint_auth_method that isn't a string";
	}
	if (supported !== undefined && !strings(supported)) {
		return "has a token_endpoint_auth_methods_supported that isn't a list of strings";
	}
	if (method !== undefined && supported !== undefined && !supported.includes(method)) {
		return "has a token_endpoint_auth_method missing from its token_endpoint_auth_methods_supported";
	}
	let methods = supported ?? (method === undefined ? ["none"] : [method]);
	if (methods.some(each => SECRET_METHODS.has(each))) {
		return "offers a client secret, which a public document can't keep";
	}
	if (!methods.includes("none")) return "doesn't offer the token endpoint method none";
	let grants = document.grant_types;
	if (grants !== undefined && (!strings(grants) || !grants.includes("authorization_code"))) {
		return "doesn't list the authorization_code grant type";
	}
	let responses = document.response_types;
	if (responses !== undefined && (!strings(responses) || !responses.includes("code"))) {
		return "doesn't list the code response type";
	}
	return { id: clientId, name, redirectUris: usable };
}

/** An HTTP date in the one form servers send (RFC 9110 5.6.7), or undefined for any other text. */
function httpDate(value: string): number | undefined {
	if (
		!/^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(
			value,
		)
	) {
		return undefined;
	}
	let time = Date.parse(value);
	// A date that doesn't exist, such as 31 February, comes back as another one.
	return !Number.isNaN(time) && new Date(time).toUTCString() === value ? time : undefined;
}

/**
 * How long a document may be used without fetching it again, as RFC 9111 4.2 reads its headers for
 * a shared cache: asked for at `sent` and answered with `headers` at `received`. 0 when they forbid
 * keeping it, it has already expired, or a date or age among them can't be read; a day at most; and
 * five minutes when they say nothing about it.
 */
export function freshFor(headers: Headers, received: number, sent = received): number {
	let directives = new Map<string, string | undefined>();
	for (let part of (headers.get("cache-control") ?? "").toLowerCase().split(",")) {
		let [name, value] = part.split("=", 2).map(each => each.trim());
		if (!name) continue;
		// A lifetime given twice can't be trusted either way: stale (RFC 9111 4.2.1).
		if ((name === "max-age" || name === "s-maxage") && directives.has(name)) return 0;
		directives.set(name, value?.replace(/^"(.*)"$/, "$1"));
	}
	if (directives.has("no-store") || directives.has("no-cache") || directives.has("private")) {
		return 0;
	}
	let date = headers.get("date");
	let dated = date === null ? undefined : httpDate(date);
	if (date !== null && dated === undefined) return 0;
	let lifetime: number;
	if (directives.has("s-maxage") || directives.has("max-age")) {
		let seconds = directives.has("s-maxage")
			? directives.get("s-maxage")
			: directives.get("max-age");
		lifetime = seconds && /^\d{1,9}$/.test(seconds) ? Number(seconds) * 1_000 : 0;
	} else if (headers.has("expires")) {
		// An Expires that isn't a date, such as "0", means already expired (RFC 9111 5.3).
		let expires = httpDate(headers.get("expires")!);
		lifetime = expires === undefined ? 0 : expires - (dated ?? received);
	} else {
		lifetime = FRESH_DEFAULT_MS;
	}
	let given = headers.get("age");
	if (given !== null && !/^\d{1,9}$/.test(given)) return 0;
	let apparent = dated === undefined ? 0 : Math.max(0, received - dated);
	let age = Math.max(apparent, Number(given ?? 0) * 1_000 + Math.max(0, received - sent));
	return Math.max(0, Math.min(FRESH_MAX_MS, lifetime - age));
}

/** `promise`, or the signal's reason once it aborts first. */
function until<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
	return new Promise((resolve, reject) => {
		if (signal.aborted) {
			reject(signal.reason);
			return;
		}
		let stop = () => reject(signal.reason);
		signal.addEventListener("abort", stop, { once: true });
		promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
	});
}

/** What `reader` reads, or undefined once that passes `DOCUMENT_MAX_BYTES`; it stops reading there. */
async function bounded(
	reader: ReadableStreamDefaultReader<Uint8Array>,
	signal: AbortSignal,
): Promise<Uint8Array | undefined> {
	let chunks: Uint8Array[] = [];
	let size = 0;
	for (;;) {
		let { done, value } = await until(reader.read(), signal);
		if (done || !value) return Buffer.concat(chunks);
		size += value.byteLength;
		if (size > DOCUMENT_MAX_BYTES) return undefined;
		chunks.push(value);
	}
}

/** Settles once `stream` has been let go of, without failing. */
function letGo(stream: { cancel(): Promise<void> } | null | undefined): Promise<void> {
	return (stream?.cancel() ?? Promise.resolve()).then(() => undefined, () => undefined);
}

/**
 * Fetches `url` from `address` and nowhere else: no DNS question is asked, no proxy the process is
 * configured with is used, and TLS checks the certificate against the URL's own host whatever the
 * process's TLS settings. `ca` adds a trusted root.
 */
export function connectPinned(
	url: URL,
	address: string,
	signal: AbortSignal,
	ca?: string,
): Promise<Response> {
	let pinned = new URL(url.href);
	pinned.hostname = address.includes(":") ? `[${address}]` : address;
	let host = url.hostname;
	return fetch(pinned, {
		headers: {
			host: url.host,
			accept: "application/json",
			"accept-encoding": "identity",
			"user-agent": "Chopin",
		},
		redirect: "manual",
		signal,
		decompress: false,
		// A proxy would make the connection, to wherever it is configured to: the checked address
		// is only kept by connecting directly.
		proxy: false,
		tls: {
			rejectUnauthorized: true,
			serverName: host,
			// A request with a check of its own gets a connection of its own, never one opened for
			// another host at the same address.
			checkServerIdentity: (_name: string, certificate: PeerCertificate) =>
				checkServerIdentity(host, certificate),
			...(ca ? { ca } : {}),
		},
	});
}

async function systemLookup(host: string): Promise<string[]> {
	let answers = await lookup(host, { all: true, verbatim: true });
	return answers.map(answer => answer.address);
}

/** What a client ID URL resolved to: its client, or why it can't be used now or at all. */
export type Resolved =
	| { kind: "client"; client: DescribedClient }
	| { kind: "refused"; why: string }
	| { kind: "unavailable"; why: string };

/** How documents are fetched: the network's own DNS and connections unless given. */
export type DocumentFetching = {
	/** Every address a host name resolves to. */
	lookup?: (host: string) => Promise<string[]>;
	/** Fetches a URL from one address, as `connectPinned` does. */
	connect?: (url: URL, address: string, signal: AbortSignal) => Promise<Response>;
	timeoutMs?: number;
};

type Options = DocumentFetching & {
	/** Chopin's own origin, which no client ID may name. */
	origin: string;
	clock: () => Date;
	/**
	 * This process's monotonic clock, in milliseconds: with `clock`, it bounds how long a document is
	 * kept (`TwoClockMoment`), and alone it counts the minute fetches are limited in.
	 * `performance.now()` unless a test gives another.
	 */
	monotonic?: () => number;
};

/**
 * Client ID metadata documents: an app names itself with an HTTPS URL, and Chopin reads its name
 * and redirect URIs from the JSON served there. Only from a public address checked in the same DNS
 * answer it connects with, never through a redirect, at most 5 KiB within 5 s, and kept only as
 * long as its cache headers allow, a day at most.
 */
export class ClientDocuments {
	readonly #origin: string;
	readonly #clock: () => Date;
	readonly #monotonic: () => number;
	readonly #resolveHost: (host: string) => Promise<string[]>;
	readonly #connect: (url: URL, address: string, signal: AbortSignal) => Promise<Response>;
	readonly #timeoutMs: number;
	/**
	 * Documents kept: when each was asked for, and for how long it is fresh from then, by both the
	 * wall clock and the monotonic clock, so neither a wall clock set back nor a suspend keeps one past
	 * its freshness.
	 */
	readonly #cache = new Map<
		string,
		{ client: DescribedClient; asked: TwoClockMoment; fresh: number }
	>();
	readonly #pending = new Map<string, Promise<Resolved>>();
	/** Lookups still open, by host: a fetch of a host being looked up waits for the same answer. */
	readonly #lookups = new Map<string, Promise<string[]>>();
	/** When this minute's fetches began, on the monotonic clock. */
	#fetches: number[] = [];
	#open = 0;

	constructor(options: Options) {
		this.#origin = options.origin;
		this.#clock = options.clock;
		this.#monotonic = options.monotonic ?? (() => performance.now());
		this.#resolveHost = options.lookup ?? systemLookup;
		this.#connect = options.connect ?? connectPinned;
		this.#timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
	}

	/** The client `clientId` describes, from the cache while it is fresh, else fetched now. */
	async resolve(clientId: string): Promise<Resolved> {
		let problem = documentUrlProblem(clientId, this.#origin);
		if (problem) return { kind: "refused", why: `Its client ID ${problem}.` };
		let cached = this.#cache.get(clientId);
		if (cached && cached.asked.left(cached.fresh) > 0) {
			return { kind: "client", client: cached.client };
		}
		this.#cache.delete(clientId);
		let pending = this.#pending.get(clientId);
		if (pending) return pending;
		let now = this.#monotonic();
		this.#fetches = this.#fetches.filter(at => at > now - 60_000);
		if (this.#fetches.length >= FETCHES_PER_MINUTE) {
			return { kind: "unavailable", why: "Chopin is reading too many app descriptions right now." };
		}
		this.#fetches.push(now);
		let fetching = this.#fetch(new URL(clientId)).finally(() => this.#pending.delete(clientId));
		this.#pending.set(clientId, fetching);
		return fetching;
	}

	/** A place for one lookup or connection, and how to give it back; undefined while all are taken. */
	#place(): (() => void) | undefined {
		if (this.#open >= OPEN_MAX) return undefined;
		this.#open++;
		let held = true;
		return () => {
			if (!held) return;
			held = false;
			this.#open--;
		};
	}

	/** The open lookup of `host`, or a new one in a place of its own; undefined when none is free. */
	#lookup(host: string): Promise<string[]> | undefined {
		let open = this.#lookups.get(host);
		if (open) return open;
		let place = this.#place();
		if (!place) return undefined;
		let started = this.#resolveHost(host);
		this.#lookups.set(host, started);
		let ended = () => {
			place();
			if (this.#lookups.get(host) === started) this.#lookups.delete(host);
		};
		started.then(ended, ended);
		return started;
	}

	async #fetch(url: URL): Promise<Resolved> {
		let busy: Resolved = {
			kind: "unavailable",
			why: "Chopin is reading too many app descriptions right now.",
		};
		let signal = AbortSignal.timeout(this.#timeoutMs);
		let host = url.hostname;
		let lookup = this.#lookup(host);
		if (!lookup) return busy;
		let addresses: string[];
		try {
			addresses = await until(lookup, signal);
		} catch {
			return { kind: "unavailable", why: `Chopin couldn't look up ${host}.` };
		}
		if (addresses.length === 0) {
			return { kind: "unavailable", why: `Chopin couldn't look up ${host}.` };
		}
		if (!addresses.every(publicAddress)) {
			return { kind: "refused", why: `${host} has an address that isn't on the public internet.` };
		}
		let ordered = [
			...addresses.filter(address => !address.includes(":")),
			...addresses.filter(address => address.includes(":")),
		];
		for (let address of ordered) {
			if (signal.aborted) break;
			let place = this.#place();
			if (!place) return busy;
			// What it answers is fresh from before it was asked, on both clocks.
			let asked = new TwoClockMoment(() => this.#clock().getTime(), this.#monotonic);
			let sent = this.#clock().getTime();
			let connecting = this.#connect(url, address, signal);
			let response: Response;
			try {
				response = await until(connecting, signal);
			} catch {
				// Not reachable at this address: the next one may be. One that answers after the
				// deadline is let go of, and keeps its place until then.
				connecting.then(late => void letGo(late.body).then(place), place);
				continue;
			}
			let { resolved, ended } = await this.#read(url, response, signal, sent, asked);
			void ended.then(place);
			return resolved;
		}
		return { kind: "unavailable", why: `Chopin couldn't reach ${host}.` };
	}

	/**
	 * What `response` says about `url`, and when its body has been read or let go of. The answer
	 * never waits for that: a body that won't end keeps only its connection's place.
	 */
	async #read(
		url: URL,
		response: Response,
		signal: AbortSignal,
		sent: number,
		asked: TwoClockMoment,
	): Promise<{ resolved: Resolved; ended: Promise<void> }> {
		let ended: Promise<void> | undefined;
		let answer = (resolved: Resolved) => ({ resolved, ended: ended ?? letGo(response.body) });
		let refused = (why: string) =>
			answer({ kind: "refused", why: `The app's description at ${url.href} ${why}.` });
		let { status } = response;
		if (status !== 200) {
			if (status >= 500 || status === 429 || status === 408) {
				return answer({ kind: "unavailable", why: `${url.host} answered ${status}.` });
			}
			return refused(
				status >= 300 && status < 400
					? "redirects elsewhere, and Chopin follows no redirect for it"
					: `answered ${status}`,
			);
		}
		if (
			!/^application\/(?:[\w.-]+\+)?json\s*(?:;|$)/i.test(
				response.headers.get("content-type") ?? "",
			)
		) {
			return refused("isn't served as JSON");
		}
		let encoding = response.headers.get("content-encoding");
		if (encoding && encoding.trim().toLowerCase() !== "identity") return refused("is compressed");
		if (Number(response.headers.get("content-length") ?? 0) > DOCUMENT_MAX_BYTES) {
			return refused("is larger than 5 KiB");
		}
		let reader = response.body?.getReader();
		let bytes: Uint8Array | undefined;
		try {
			bytes = reader ? await bounded(reader, signal) : new Uint8Array();
		} catch {
			ended = letGo(reader);
			return answer({
				kind: "unavailable",
				why: `${url.host} didn't send the whole description in time.`,
			});
		}
		ended = letGo(reader);
		if (!bytes) return refused("is larger than 5 KiB");
		let value: unknown;
		try {
			value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
		} catch {
			return refused("isn't valid JSON");
		}
		let client = described(url.href, value);
		if (typeof client === "string") return refused(client);
		let fresh = freshFor(response.headers, this.#clock().getTime(), sent);
		this.#cache.delete(url.href);
		if (fresh > 0) this.#cache.set(url.href, { client, asked, fresh });
		if (this.#cache.size > CACHED_DOCUMENTS) this.#cache.delete(this.#cache.keys().next().value!);
		return answer({ kind: "client", client });
	}
}
