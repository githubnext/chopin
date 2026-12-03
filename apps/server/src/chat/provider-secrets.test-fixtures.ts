/**
 * A provider's words for a refused key, echoing credentials in the shapes redaction misses, each on
 * its own and all together: a PEM block, a JSON-escaped token, a JSON-escaped Authorization header
 * and a bare Basic credential. Each secret is written in parts, so a secret scanner reading this
 * file doesn't take a fake for a credential.
 */

const KEY = ["sk", "proj", "abcdefghijklmnop0123"].join("-");
const BASIC = ["dXNlcjpteX", "NlY3JldA=="].join("");
const TOKEN = ["tokSecret", "NoDigits"].join("");
const PEM = ["MIIEvQIBADANBgkqhkiG9w0BAQEFAASC", "BKcwggSjAgEAAoIBAQC9"].join("");
const PRIVATE_KEY = ["PRIVATE", "KEY"].join(" ");

/** Every secret the words below hold. */
export const PROVIDER_SECRETS = [KEY, BASIC, TOKEN, PEM];

/** The provider's words for each shape, and for all of them at once over several lines. */
export function providerWordsWithSecrets(): Record<string, string> {
	let shapes = {
		pem: `401: {"key":"-----BEGIN ${PRIVATE_KEY}-----\\n${PEM}\\n-----END ${PRIVATE_KEY}-----"}`,
		"raw pem":
			`401: invalid key\n-----BEGIN ${PRIVATE_KEY}-----\n${PEM}\n-----END ${PRIVATE_KEY}-----`,
		"escaped token": `401: {"body":"{\\"token\\":\\"${TOKEN}\\"}"}`,
		"escaped authorization": `401: {"body":"{\\"authorization\\":\\"Basic ${BASIC}\\"}"}`,
		"bare basic": `401: Invalid Basic ${BASIC}`,
	};
	return {
		...shapes,
		all: `401: Incorrect API key provided: ${KEY}\n${Object.values(shapes).join("\n")}\n`
			+ "    at request (provider.ts:12)",
	};
}
