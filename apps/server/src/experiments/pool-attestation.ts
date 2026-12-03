/**
 * Pairing a pool machine with what Azure says it is: the access token its managed identity gets
 * from the instance metadata service, for an audience of this server's, signed by the tenant. A
 * machine that presents one is the Azure virtual machine the token names, in a resource group or
 * Flexible scale set the operator allowed, and pairs as a pool machine labelled by its name, with
 * no operator's key. Anything else is refused, saying only which kind of refusal it is.
 */

import { createPublicKey, verify } from "node:crypto";

import type { KeyObject } from "node:crypto";

/** How Chopin checks a pool machine's attestation (`CHOPIN_POOL_ATTESTATION_*`). */
export type PoolAttestationConfig = {
	/** The Entra tenant whose keys sign the tokens. */
	tenant: string;
	/** The audience pool machines ask the metadata service for. */
	audience: string;
	/** Lower-cased resource-group or Flexible scale set IDs a pool machine must lie in. */
	resources: readonly string[];
	/** The managed identities' object IDs a token's `oid` must be one of, when set. */
	principals?: ReadonlySet<string>;
};

/**
 * Why an attestation was refused: `check` is which check it failed, for the server's log; the
 * machine is told only `code`.
 */
export class AttestationRefused extends Error {
	constructor(
		readonly code: "attestation-invalid" | "attestation-not-a-vm",
		readonly check: string,
	) {
		super(check);
		this.name = "AttestationRefused";
	}
}

/** How far the machine's clock and the tenant's may disagree about a token's times, in seconds. */
const SKEW_S = 5 * 60;
/** The least time between two reads of the tenant's keys, for a key nobody has seen. */
const REFRESH_MS = 60_000;
/** How long the tenant's keys are taken as read: a key it removed is trusted no longer than this. */
const MAX_AGE_MS = 24 * 60 * 60_000;
const REQUEST_TIMEOUT_MS = 15_000;

const RESOURCE_GROUP = /^\/subscriptions\/[^/]+\/resourcegroups\/[^/]+$/;
const SCALE_SET =
	/^(\/subscriptions\/[^/]+\/resourcegroups\/[^/]+)\/providers\/microsoft\.compute\/virtualmachinescalesets\/([^/]+)$/;
/** A virtual machine's ID, lower-cased, with a name Azure allows: up to 64 of letters, digits, `_`, `-`, `.`. */
const VIRTUAL_MACHINE =
	/^\/subscriptions\/[^/]+\/resourcegroups\/[^/]+\/providers\/microsoft\.compute\/virtualmachines\/([a-z0-9_][a-z0-9_.-]{0,63})$/;

/** Whether `id`, lower-cased, is an allowed place for pool machines: a resource group or scale set. */
export function allowedResource(id: string): boolean {
	return RESOURCE_GROUP.test(id) || SCALE_SET.test(id);
}

/** The virtual machine `id` names, lower-cased, with its name; undefined if it names none. */
export function virtualMachine(id: string): { resourceId: string; name: string } | undefined {
	let resourceId = id.toLowerCase();
	let name = VIRTUAL_MACHINE.exec(resourceId)?.[1];
	return name ? { resourceId, name } : undefined;
}

type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/**
 * The tenant's signing keys, read from its key set and kept for a day: a token signed with a key
 * not among them reads the set again, at most once a minute, however many such tokens come.
 */
export class TenantKeys {
	readonly #url: string;
	readonly #fetch: Fetch;
	readonly #clock: () => number;
	#keys = new Map<string, KeyObject>();
	#readAt: number | undefined;
	#reading: Promise<void> | undefined;

	constructor(
		tenant: string,
		options: { fetch?: Fetch; clock?: () => number; url?: string } = {},
	) {
		this.#url = options.url
			?? `https://login.microsoftonline.com/${encodeURIComponent(tenant)}/discovery/v2.0/keys`;
		this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
		this.#clock = options.clock ?? Date.now;
	}

	async key(kid: string): Promise<KeyObject | undefined> {
		let age = this.#readAt === undefined ? Infinity : this.#clock() - this.#readAt;
		let known = age < MAX_AGE_MS ? this.#keys.get(kid) : undefined;
		if (known) return known;
		if (!this.#reading) {
			if (age < REFRESH_MS) return undefined;
			// Only a read that answered counts: one that failed is tried again by the next token.
			let reading = this.#read().then(() => void (this.#readAt = this.#clock()));
			this.#reading = reading.finally(() => this.#reading = undefined);
		}
		await this.#reading;
		return this.#keys.get(kid);
	}

	async #read(): Promise<void> {
		let response = await this.#fetch(this.#url, {
			redirect: "error",
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});
		if (!response.ok) throw new Error(`the tenant's keys answered ${response.status}`);
		let body = await response.json() as { keys?: unknown };
		let keys = new Map<string, KeyObject>();
		for (let jwk of Array.isArray(body.keys) ? body.keys : []) {
			let { kid, kty, use, key_ops: operations } = (jwk ?? {}) as {
				kid?: unknown;
				kty?: unknown;
				use?: unknown;
				key_ops?: unknown;
			};
			// Only signing keys: one the tenant publishes for encryption signs nothing.
			if (
				typeof kid !== "string" || kty !== "RSA" || (use !== undefined && use !== "sig")
				|| (operations !== undefined
					&& !(Array.isArray(operations) && operations.includes("verify")))
			) {
				continue;
			}
			try {
				keys.set(kid, createPublicKey({ key: jwk as JsonWebKey, format: "jwk" }));
			} catch {
				// A key Node can't read signs nothing Chopin accepts.
			}
		}
		// A set with nothing to sign with is a read that failed: the keys Chopin has stay.
		if (!keys.size) throw new Error("the tenant's key set holds no signing key");
		this.#keys = keys;
	}
}

function part(value: string | undefined): Record<string, unknown> | undefined {
	if (!value) return undefined;
	try {
		let parsed: unknown = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? parsed as Record<string, unknown>
			: undefined;
	} catch {
		return undefined;
	}
}

/**
 * The Azure virtual machine an attestation `token` is for, once every check passes: its resource
 * ID, lower-cased, its name, and when the token was issued (ms). It must be signed (RS256) with
 * one of the tenant's keys, issued by the tenant for Chopin's audience, current within five
 * minutes either way, by one of the allowed identities where they are named, and name a virtual
 * machine in an allowed resource group or Flexible scale set: its own ID (`xms_az_rid`) for a
 * user-assigned identity, whose `xms_mirid` names the identity, else `xms_mirid`. Refuses with
 * `AttestationRefused`.
 */
export async function attestedMachine(
	config: PoolAttestationConfig,
	keys: Pick<TenantKeys, "key">,
	token: string,
	now = Date.now(),
): Promise<{ resourceId: string; name: string; issuedAt: number }> {
	let invalid = (check: string): never => {
		throw new AttestationRefused("attestation-invalid", check);
	};
	let [encodedHeader, encodedClaims, signature, rest] = token.split(".");
	let header = part(encodedHeader);
	let claims = part(encodedClaims);
	if (!header || !claims || !signature || rest !== undefined) invalid("not a token");
	if (header!.alg !== "RS256" || typeof header!.kid !== "string") invalid("algorithm");
	let key = await keys.key(header!.kid as string);
	if (!key) invalid("unknown key");
	let signed = verify(
		"RSA-SHA256",
		Buffer.from(`${encodedHeader}.${encodedClaims}`),
		key!,
		Buffer.from(signature!, "base64url"),
	);
	if (!signed) invalid("signature");
	let { iss, aud, tid, exp, nbf, iat, oid } = claims!;
	let tenant = config.tenant;
	if (
		iss !== `https://sts.windows.net/${tenant}/`
		&& iss !== `https://login.microsoftonline.com/${tenant}/v2.0`
	) invalid("issuer");
	if (aud !== config.audience) invalid("audience");
	if (tid !== tenant) invalid("tenant");
	let seconds = now / 1000;
	if (
		typeof exp !== "number" || typeof nbf !== "number" || typeof iat !== "number"
		|| exp <= seconds - SKEW_S || nbf > seconds + SKEW_S || iat > seconds + SKEW_S
	) invalid("time");
	if (config.principals && (typeof oid !== "string" || !config.principals.has(oid.toLowerCase()))) {
		invalid("principal");
	}
	let named = typeof claims!.xms_az_rid === "string" ? claims!.xms_az_rid : claims!.xms_mirid;
	let vm = typeof named === "string" ? virtualMachine(named) : undefined;
	if (!vm) throw new AttestationRefused("attestation-not-a-vm", "not a virtual machine");
	let { resourceId, name } = vm;
	let allowed = config.resources.some(entry => {
		if (RESOURCE_GROUP.test(entry)) {
			return resourceId.startsWith(`${entry}/providers/microsoft.compute/virtualmachines/`);
		}
		let scaleSet = SCALE_SET.exec(entry);
		return !!scaleSet
			&& resourceId.startsWith(`${scaleSet[1]}/providers/microsoft.compute/virtualmachines/`)
			&& name.startsWith(`${scaleSet[2]}_`) && name.length > scaleSet[2]!.length + 1;
	});
	if (!allowed) invalid("not allowed");
	return { resourceId, name, issuedAt: (iat as number) * 1000 };
}
