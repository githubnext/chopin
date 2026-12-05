# Pool signed objects

This reference is for anyone who implements a verifier or signer of Chopin's pool signed objects, such as a pool
machine's privileged image helper. It describes the envelope, how to sign and verify one, the purposes, key rotation
and the test vectors. It doesn't describe what each purpose's fields mean to the operation that uses them; each
operation's own documentation does.

The implementation is `apps/server/src/experiments/pool-signed.ts`, and the test vectors are
`apps/server/src/experiments/pool-signed.vectors.json`.

## Terms

- **Signed object:** a set of fields, with a purpose and an expiry, signed with Ed25519.
- **Envelope:** a signed object as it travels, a JSON object with four fields.
- **Canonical JSON:** JSON with object keys sorted by their UTF-16 code units, no whitespace, and integers only.
  Strings are written as ECMAScript's `JSON.stringify` writes them: only `"`, `\` and control characters are
  escaped, so `"n"` is never written `"\u006e"`.
- **Key ID:** the first 16 hex digits of the SHA-256 of an Ed25519 public key's 32 raw bytes.

## Envelope

An envelope is a JSON object with exactly these four fields:

| Field       | Value                                                                                                       |
| ----------- | ----------------------------------------------------------------------------------------------------------- |
| `v`         | `1`                                                                                                         |
| `keyId`     | The key ID of the public key that verifies the signature.                                                   |
| `payload`   | The base64url (no padding) of the signed object's canonical JSON, in UTF-8.                                 |
| `signature` | The base64url (no padding) of the Ed25519 signature over the domain string followed by the payload's bytes. |

The payload is a JSON object holding the operation's fields, plus these two:

| Field       | Value                                                                                   |
| ----------- | --------------------------------------------------------------------------------------- |
| `purpose`   | What the object is for. See [Purposes](#purposes).                                      |
| `expiresAt` | When the object stops being valid, in milliseconds since the Unix epoch, as an integer. |

The domain string is the 29 bytes `chopin-pool-signed-object/v1` followed by a line feed (`\n`). Every signature
covers it, so a signature made for this format verifies nowhere else.

An envelope is at most 16 KiB of JSON.

## Purposes

Each operation accepts exactly one purpose and refuses an object signed for any other:

| Purpose         | Signed by | For                                                              |
| --------------- | --------- | ---------------------------------------------------------------- |
| `pair`          | Chopin    | The challenge a pool machine answers when it pairs.              |
| `register-key`  | Chopin    | The challenge that binds a machine's helper key to that machine. |
| `record`        | Chopin    | What a machine wakes: the expected digest of a saved generation. |
| `builder-lease` | Chopin    | A machine's lease to build one repository's base.                |
| `checkpoint`    | A helper  | The digest of a saved generation.                                |
| `base`          | A helper  | The digest of a repository's base.                               |

## Sign an object

To sign an object, follow these steps:

1. Make the payload object: the operation's fields, plus `purpose` and `expiresAt`. The fields must not include
   `purpose` or `expiresAt` themselves.
2. Serialize the payload as canonical JSON, in UTF-8. Refuse floats, integers outside ±(2^53 − 1), and undefined
   values.
3. Sign the domain string followed by those bytes with the Ed25519 private key.
4. Write the envelope: `v` is `1`, `keyId` is the key's ID, and `payload` and `signature` are base64url without
   padding.

## Verify an object

To verify an envelope against a set of trusted public keys, for one purpose, at the current time, follow these steps.
Stop at the first step that fails, and refuse the object for the reason in brackets:

1. Check that the envelope is at most 16 KiB of JSON (`too-large`).
2. Check that it's an object with exactly `v`, `keyId`, `payload` and `signature`, and that `v` is `1` (`malformed`).
3. Decode `payload` and `signature` from base64url, and check that each is the one base64url encoding of its bytes,
   without padding, and that the signature is 64 bytes (`malformed`). Re-encode the decoded bytes and compare: a
   lenient decoder accepts other strings for the same bytes, such as one with an extra character.
4. Find the trusted key whose ID is `keyId` (`unknown-key`). Compute each trusted key's ID yourself; never take it
   from configuration.
5. Verify the signature over the domain string followed by the payload's decoded bytes (`bad-signature`). Don't parse
   the payload before this step succeeds.
6. Parse the payload as a JSON object, and check that its bytes are its own canonical JSON (`malformed`). This
   refuses a payload with whitespace, keys out of order, a key twice, or a number that isn't an integer as written,
   such as `2e3`.
7. Check that `purpose` is the one the operation accepts (`wrong-purpose`).
8. Check that `expiresAt` is an integer (`malformed`), and that the current time is before it (`expired`).

The object's fields are then the payload's fields other than `purpose` and `expiresAt`.

Steps 3 and 6 give each object exactly one envelope that verifies. An operation that must accept an object once, such
as a pairing challenge, can then remember what it accepted by any of the envelope's strings.

A verified object can be presented again until it expires: verification doesn't remember what it accepted. An
operation that must happen once puts its own nonce or lease ID in the signed fields, keeps the ones it has accepted
until they expire, and limits how far ahead `expiresAt` may be.

## Rotate a key

A verifier trusts a set of public keys, so a signing key can be rotated without a gap:

1. Add the new public key to every verifier's trusted set.
2. Sign with the new key.
3. After the last object signed with the old key has expired, remove the old key from every trusted set.

## Test vectors

`apps/server/src/experiments/pool-signed.vectors.json` holds test vectors for other implementations. Its keys are
test keys, published on purpose; never use them for anything else. It contains:

- `signingKey` and `otherKey`: two Ed25519 keys, as PKCS#8 PEM, with their raw public keys and key IDs;
- `now`: the time at which to verify;
- `valid`: objects signed with `signingKey`, each with its fields, its canonical payload and its envelope. Ed25519
  signatures are deterministic, so signing the same fields gives the same envelope byte for byte;
- `refused`: envelopes that a verifier trusting `signingKey` alone refuses, each with the reason (`why`), the time
  to verify at, if it differs from `now`, and sometimes a `note` saying what's wrong with it. Some are signed by
  `signingKey` over a payload that isn't canonical JSON, so a verifier that skips step 6 accepts them.
