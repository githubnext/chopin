import type { CredentialForm } from "./port";

const decoder = new TextDecoder("utf-8", { fatal: true });

/**
 * How `value` is sealed, read from its own bytes as the database reads it (`credential_form` in
 * migration 111): `local`, `kv:<key ID with its version>`, or `unknown`.
 */
export function credentialForm(value: Uint8Array): CredentialForm {
	if (value.length >= 1 && value[0] === 1) return "local";
	if (value.length >= 3 && value[0] === 2) {
		let length = value[1]! * 256 + value[2]!;
		if (length > 0 && value.length >= 3 + length) {
			try {
				let id = decoder.decode(value.subarray(3, 3 + length));
				// PostgreSQL's text holds no NUL, so the database reads such an ID as no form at all.
				return id.includes("\0") ? "unknown" : `kv:${id}`;
			} catch {
				return "unknown";
			}
		}
	}
	return "unknown";
}

/**
 * Whether a value sealed as `form` is one that `fenced`, a form or `kv:*`, covers: so a fence of
 * `kv:*` covers every Key Vault form, listed anywhere or not.
 */
export function coveredBy(form: CredentialForm, fenced: CredentialForm): boolean {
	return form === fenced || (fenced === "kv:*" && form.startsWith("kv:"));
}
