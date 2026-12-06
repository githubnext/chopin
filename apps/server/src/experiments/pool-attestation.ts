/**
 * Pairing a pool machine with what Azure says it is: the access token its user-assigned managed
 * identity gets from the instance metadata service for Azure Resource Manager, signed by the
 * tenant. Azure names the virtual machine (`xms_az_rid`) and the identity (`xms_mirid`) only in
 * tokens for its own resources, never for a custom audience such as an `api://` app registration,
 * so the audience is Azure Resource Manager's, as HashiCorp Vault's Azure auth takes it. A machine
 * that presents one is the virtual machine the token names, in a resource group or Flexible scale
 * set the operator allowed, and pairs as a pool machine labelled by its name, with no operator's
 * key. Anything else is refused, saying only which kind of refusal it is.
 *
 * `jose` verifies the token (RS256, the tenant's keys, the v1 issuer, the audience, the times);
 * Chopin's own rules are the claims that say which identity and which machine.
 */

import { createRemoteJWKSet, customFetch, errors, jwtVerify } from "jose";

import type { JWTVerifyGetKey } from "jose";

/** How Chopin checks a pool machine's attestation (`CHOPIN_POOL_ATTESTATION_*`). */
export type PoolAttestationConfig = {
	/** The Entra tenant whose keys sign the tokens. */
	tenant: string;
	/** The audience pool machines ask the metadata service for: Azure Resource Manager's. */
	audience: string;
	/** Lower-cased resource-group or Flexible scale set IDs a pool machine must lie in. */
	resources: readonly string[];
	windowsResources?: readonly string[];
	/** The user-assigned identities' object IDs, one of which a token's `oid` must be. */
	principals: ReadonlySet<string>;
	/** The same identities' resource IDs, lower-cased, one of which a token's `xms_mirid` must be. */
	identities: ReadonlySet<string>;
	/**
	 * POOL_COPIER_SCALE_SET, lower-cased: the Flexible scale set whose machines alone copy a fork's
	 * sealed saved point, as the VM each paired with says (`inScaleSet`). None: no machine copies.
	 */
	copierSet?: string;
};

/**
 * Why an attestation was refused: `check` is which check it failed, for the server's log; the
 * machine is told only `code`.
 */
export class AttestationRefused extends Error {
	constructor(
		readonly code: "attestation-invalid" | "attestation-not-a-vm" | "attestation-issuer-unpinned",
		readonly check: string,
	) {
		super(check);
		this.name = "AttestationRefused";
	}
}

/** How far the machine's clock and the tenant's may disagree about a token's times, in seconds. */
const SKEW_S = 5 * 60;
/** The oldest a token may be, in seconds: a day, and an hour to spare. */
const MAX_AGE_S = 25 * 60 * 60;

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

/**
 * Whether the virtual machine `resourceId`, as it paired with its VM's attestation, is an instance of
 * the Flexible scale set `set`: in that set's resource group, and named for it as Azure names its
 * instances, the set's name, `_`, and 8 hex digits, so another set whose name begins with
 * this one's never counts: `<set>_<8 hex digits>`, as `windowsPoolVm` reads a Windows set's.
 */
export function inScaleSet(set: string, resourceId: string | undefined): boolean {
	let scaleSet = SCALE_SET.exec(set.toLowerCase());
	let vm = resourceId === undefined ? undefined : virtualMachine(resourceId);
	if (!scaleSet || !vm) return false;
	let [, group, name] = scaleSet;
	return vm.resourceId.startsWith(`${group}/providers/microsoft.compute/virtualmachines/`)
		&& vm.name.startsWith(`${name}_`) && /^[0-9a-f]{8}$/.test(vm.name.slice(name!.length + 1));
}

export function allowedPoolVm(
	config: PoolAttestationConfig,
	vm: { resourceId: string; name: string },
): boolean {
	let { resourceId, name } = vm;
	return config.resources.some(entry => {
		if (RESOURCE_GROUP.test(entry)) {
			return resourceId.startsWith(`${entry}/providers/microsoft.compute/virtualmachines/`);
		}
		let scaleSet = SCALE_SET.exec(entry);
		return !!scaleSet
			&& resourceId.startsWith(`${scaleSet[1]}/providers/microsoft.compute/virtualmachines/`)
			&& name.startsWith(`${scaleSet[2]}_`) && name.length > scaleSet[2]!.length + 1;
	});
}

export function allowedWindowsPoolSet(id: string, resources: readonly string[]): boolean {
	let set = SCALE_SET.exec(id);
	return !!set && (resources.includes(id) || resources.includes(set[1]!));
}

export function windowsPoolVm(
	config: PoolAttestationConfig,
	vm: { resourceId: string; name: string },
): boolean {
	return config.windowsResources?.some(id => {
		let set = SCALE_SET.exec(id);
		if (
			!set || !vm.resourceId.startsWith(`${set[1]}/providers/microsoft.compute/virtualmachines/`)
		) return false;
		let prefix = `${set[2]}_`;
		return vm.name.startsWith(prefix) && /^[0-9a-f]{8}$/.test(vm.name.slice(prefix.length));
	}) ?? false;
}

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/**
 * The tenant's signing keys, where its v1 OpenID configuration says they are (`jwks_uri`), for
 * `jwtVerify`: kept for a day, and read again for a key not among them at most once a minute.
 * A read that fails, or a set `jose` can't read, is no refusal: the machine asks again.
 */
export function tenantKeys(options: { fetch?: Fetch; url?: string } = {}): JWTVerifyGetKey {
	return createRemoteJWKSet(
		new URL(options.url ?? "https://login.microsoftonline.com/common/discovery/keys"),
		{
			timeoutDuration: 15_000,
			cooldownDuration: 60_000,
			cacheMaxAge: 24 * 60 * 60_000,
			...(options.fetch ? { [customFetch]: options.fetch } : {}),
		},
	);
}

/** Which check a refusal of `jose`'s failed, or undefined for a failure that is no refusal. */
function joseCheck(error: unknown): string | undefined {
	if (error instanceof errors.JWTClaimValidationFailed) {
		return error.claim === "iss" ? "issuer" : error.claim === "aud" ? "audience" : "time";
	}
	if (error instanceof errors.JWTExpired) return "time";
	if (error instanceof errors.JWSSignatureVerificationFailed) return "signature";
	if (error instanceof errors.JOSEAlgNotAllowed || error instanceof errors.JOSENotSupported) {
		return "algorithm";
	}
	if (
		error instanceof errors.JWKSNoMatchingKey || error instanceof errors.JWKSMultipleMatchingKeys
	) {
		return "unknown key";
	}
	if (error instanceof errors.JWTInvalid || error instanceof errors.JWSInvalid) {
		return "not a token";
	}
	return undefined;
}

/**
 * The Azure virtual machine an attestation `token` is for, once every check passes: its resource
 * ID, lower-cased, its name, and when the token was issued (ms). `jose` checks that it is signed
 * (RS256) with one of the tenant's keys, by the tenant's v1 issuer, for Chopin's audience, and
 * current within five minutes either way. Then it must be a v1 token of the tenant, of one of the
 * allowed identities, by its object ID (`oid`) and its resource ID (`xms_mirid`), and name the
 * virtual machine it came from (`xms_az_rid`) in an allowed resource group or Flexible scale set.
 * Refuses with `AttestationRefused`; a failure to read the tenant's keys is thrown as it is.
 */
export async function attestedMachine(
	config: PoolAttestationConfig,
	keys: JWTVerifyGetKey,
	token: string,
	now = Date.now(),
): Promise<{ resourceId: string; name: string; issuedAt: number }> {
	let invalid = (check: string): never => {
		throw new AttestationRefused("attestation-invalid", check);
	};
	let claims;
	try {
		({ payload: claims } = await jwtVerify(token, keys, {
			algorithms: ["RS256"],
			issuer: `https://sts.windows.net/${config.tenant}/`,
			audience: config.audience,
			clockTolerance: SKEW_S,
			// A metadata service token lives a day: this bound is what makes jose refuse one issued
			// in the future.
			maxTokenAge: MAX_AGE_S,
			currentDate: new Date(now),
			requiredClaims: ["iat", "nbf", "exp"],
		}));
	} catch (error) {
		let check = joseCheck(error);
		if (check === undefined) throw error;
		return invalid(check);
	}
	if (claims.ver !== "1.0") invalid("version");
	if (claims.tid !== config.tenant) invalid("tenant");
	let { oid, xms_mirid: identity, xms_az_rid: named } = claims;
	if (typeof oid !== "string" || !config.principals.has(oid.toLowerCase())) invalid("principal");
	if (typeof identity !== "string" || !config.identities.has(identity.toLowerCase())) {
		invalid("identity");
	}
	let vm = typeof named === "string" ? virtualMachine(named) : undefined;
	if (!vm) throw new AttestationRefused("attestation-not-a-vm", "not a virtual machine");
	if (!allowedPoolVm(config, vm)) invalid("not allowed");
	return { ...vm, issuedAt: (claims.iat as number) * 1000 };
}
