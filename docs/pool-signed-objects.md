# Pool signed objects

This reference is for anyone implementing a verifier or signer of Chopin's pool signed objects, such as a pool machine's privileged image helper. It describes the envelope, signing and verification steps, purposes, key rotation, and test vectors. It doesn't describe what each purpose's fields mean to the operation that uses them; each operation's own documentation covers that.

The reference implementation lives in `apps/server/src/experiments/pool-signed.ts`, and the test vectors live in `apps/server/src/experiments/pool-signed.vectors.json`.

## Terms

This page uses the following terms:

- **Signed object:** A set of fields, with a purpose and an expiry, signed with Ed25519.
- **Envelope:** A signed object on the wire, formatted as a four-field JSON object.
- **Canonical JSON:** JSON with object keys sorted by UTF-16 code units, no whitespace, and safe integers only. Strings follow ECMAScript's `JSON.stringify` escaping (only `"`, `\`, and control characters are escaped, so `"n"` is never written `"\u006e"`). Strings and keys must be well-formed Unicode with no lone surrogates.
- **Key ID:** The first 16 lowercase hex digits of the SHA-256 hash of an Ed25519 public key's 32 raw bytes.
- **Depth:** Nesting depth of a payload. The top-level payload object is depth 1, and each nested object or array adds 1. Maximum depth is 32.

## Envelope

An envelope is a JSON object with exactly the following four fields:

| Field       | Value                                                                                                      |
| ----------- | ---------------------------------------------------------------------------------------------------------- |
| `v`         | `1`                                                                                                        |
| `keyId`     | The key ID of the public key that verifies the signature.                                                  |
| `payload`   | The unpadded base64url encoding of the signed object's canonical JSON in UTF-8.                            |
| `signature` | The unpadded base64url encoding of the Ed25519 signature over the domain string followed by payload bytes. |

The payload is a JSON object holding the operation's fields plus the following two required fields:

| Field       | Value                                                                                   |
| ----------- | --------------------------------------------------------------------------------------- |
| `purpose`   | What the object is for. See [Purposes](#purposes).                                      |
| `expiresAt` | When the object stops being valid, in milliseconds since the Unix epoch, as an integer. |

The domain string is 29 bytes: the 28 ASCII bytes `chopin-pool-signed-object/v1` followed by a line feed (`\n`). Every signature covers it so a signature made for this format verifies nowhere else.

An envelope is at most 16 KiB (16,384 bytes) of UTF-8 JSON.

## Purposes

Each operation accepts one purpose and refuses objects signed for any other. The following table lists every purpose:

| Purpose         | Signed by | For                                                                 |
| --------------- | --------- | ------------------------------------------------------------------- |
| `pair`          | Chopin    | The challenge a pool machine answers when it pairs.                 |
| `register-key`  | Chopin    | The challenge that binds a machine's helper key to that machine.    |
| `record`        | Chopin    | The expected digest of a saved generation or a prepared base image. |
| `builder-lease` | Chopin    | A machine's lease to build one repository's base.                   |
| `checkpoint`    | A helper  | The digest of a saved generation.                                   |
| `base`          | A helper  | The digest of a repository's base.                                  |

For the fields of `builder-lease` and `base`, see [Build repository bases on pool builders](pool-image-bases.md).

## Sign an object

To sign an object, follow these steps:

1. Build the payload object from the operation's fields plus `purpose` and `expiresAt`. The operation's fields must not include `purpose` or `expiresAt`.
2. Serialize the payload as canonical UTF-8 JSON. Refuse floats, integers outside ±(2^53 − 1), `undefined` values, lone surrogates, and payloads deeper than 32 levels.
3. Sign the domain string concatenated with those payload bytes using the Ed25519 private key.
4. Emit the envelope with `v: 1`, `keyId`, and unpadded base64url strings for `payload` and `signature`.

## Verify an object

To verify an envelope against a set of trusted public keys for one purpose at the current time, run these checks in order. Stop at the first failure and refuse the object with the reason in parentheses:

1. If the envelope arrives as text, verify it's at most 16 KiB in UTF-8 (`too-large`), then parse it (`malformed`).
2. Verify it's an object with exactly `v`, `keyId`, `payload`, and `signature`, where `v` is `1`, `keyId` is 16 lowercase hex digits, and `payload` and `signature` are strings (`malformed`). Verify the serialized four-field JSON is at most 16 KiB in UTF-8 (`too-large`).
3. Decode `payload` and `signature` from base64url and confirm each is the canonical unpadded base64url encoding of its bytes and that `signature` is 64 bytes (`malformed`). Re-encode decoded bytes and compare so lenient decoders don't accept non-canonical trailing characters.
4. Look up the trusted key whose computed ID equals `keyId` (`unknown-key`). Always compute each trusted key's ID yourself rather than taking it from configuration.
5. Verify the Ed25519 signature over the domain string followed by the decoded payload bytes (`bad-signature`). Never parse the payload before this step succeeds.
6. Parse the payload as a JSON object and verify it's at most 32 levels deep and its exact bytes equal its canonical JSON (`malformed`). This rejects whitespace, out-of-order or duplicate keys, and non-canonical integers such as `2e3`. The depth cap keeps implementations with different parser limits in agreement.
7. Verify that `purpose` equals the expected purpose (`wrong-purpose`).
8. Verify that `expiresAt` is an integer (`malformed`) and that the current time is strictly before `expiresAt` (`expired`).

The operation's fields are the payload fields other than `purpose` and `expiresAt`.

Steps 3 and 6 ensure each payload byte sequence and signature byte sequence has one text encoding, not that signatures are unique: anyone holding the private key can produce another valid signature over the same payload, and envelope JSON whitespace or field order can vary. Never identify an object by its envelope text or signature.

Verification is stateless, so a verified object can be replayed until it expires. Any one-time operation (such as a pairing challenge) must include its own nonce or lease ID in the signed fields, track accepted values until expiry, and bound how far ahead `expiresAt` can be.

## Trust the right keys

A verifier trusts only the keys permitted for the purpose it checks:

- **`pair`, `register-key`, `record`, and `builder-lease`:** Chopin's pool signing keys.
- **`checkpoint` and `base`:** Only the helper key registered for the specific machine the object must come from — never a set shared across machines, and never Chopin's keys.

Supply each trusted key as 32 raw bytes in canonical unpadded base64url; refuse other formats. Verifiers also refuse invalid public keys that no key pair can produce: non-canonical point encodings (y coordinate ≥ 2^255 − 19) or points of small order, which can accept forged signatures without a private key. Trust a helper key only after its machine signs a challenge with it, and store the full key rather than its ID alone.

## Records a helper uses to restore files

Chopin issues a `record` for one receiving helper key, expiring within five minutes. The following table lists the fields each operation reads in addition to `purpose` and `expiresAt`:

| Operation             | Fields in addition to `purpose` and `expiresAt`                                  |
| --------------------- | -------------------------------------------------------------------------------- |
| Attach a saved image  | `document`, `generation`, `digest`, `helperKeyId`, `guestBase`\*, `attested`\*\* |
| Adopt a prepared base | `baseId`, `digest`, `helperKeyId`                                                |

\* Included only when the image's base has a guest base.\
\*\* Included only when the wake resumes a saved memory image.

Field formats and rules for `record`:

- **`generation`:** Nonnegative integer (`0` names the initial image before the first save).
- **`digest`:** 64 lowercase hexadecimal characters.
- **`helperKeyId`:** Key ID of the receiving helper's registered key.
- **`guestBase`:** 64 lowercase hexadecimal characters naming the pool image digest of the guest base attested by the base's builder. Chopin copies it unchanged into every generation record on chains made from that base. Every Windows base carries one; Chopin refuses to sign records for a Windows base missing `guestBase` so it must be rebuilt (`409 guest-base-missing` after Windows pool machines support snapshot images; until then, `404 snapshot-unsupported-os`). Linux bases made in place omit `guestBase`.
- **`attested`:** Optional memory-resume object copied verbatim from the helper's signed checkpoint (`document`, `terminal`, `parent`, `memory`, `state`, `config`, and `compat`). The helper refuses to restore memory unless `attested.document` matches `document` and `attested.terminal` is `true`, then verifies each file against its digest and byte size.

### Checkpoints

A helper signs a `checkpoint` to attest a saved generation. The following fields appear in every checkpoint:

- `document`, `chain` (the save history assigned by Chopin; resetting the Planner assigns a new chain so older checkpoints can't write to it), positive integer `generation`, `baseId`, 64-character lowercase hex `digest`, and `turn`.
- `copyOf`: Required for a fork copier (the exact 64-character lowercase hex attestation fingerprint of the saved point it copied) and omitted on every other checkpoint. Chopin rejects any checkpoint whose `copyOf` doesn't match the expected value (present and equal for a fork copy; absent otherwise).

A sleep checkpoint that saves memory also carries all six memory fields together (or none of them):

- `memory`, `state`, and `config`: each `{ "digest": HEX64, "bytes": POSITIVE_INT }`.
- `parent`: positive integer generation or `null`.
- `compat`: runner build profile with exact keys and value types:
  - `cpuFeatures`: 64-character lowercase hex SHA-256 or `null`.
  - `vmm`: 64-character lowercase hex SHA-256.
  - `snapshotFormat`: nonnegative integer.
  - `firmware`: 64-character lowercase hex SHA-256.
  - `toolsDisk`: 64-character lowercase hex SHA-256 or `null`.
  - `devices`: 64-character lowercase hex SHA-256.
  - `memoryBytes`: positive integer.
- `terminal`: boolean (`true` indicates the VM never ran after saving).

Chopin enforces these rules when recording a checkpoint:

- **Expiry and clock skew:** The helper signs checkpoints to expire 400 days from signing. Chopin accepts `expiresAt` up to 400 days and 5 minutes ahead of its own clock (allowing a helper clock up to 5 minutes fast) and refuses expired checkpoints with no grace period.
- **Lease and manifest verification:** Chopin records a generation only for a turn granted to that machine's lease. Before recording, Chopin reads the generation's manifest from the snapshot store using a read-only credential and stores its SHA-256 hash; later reads (such as for a restore alias) must match that hash.
- **Scope and restores:** A recorded generation stays available unless Chopin revokes its signer. A checkpoint attests a save; it doesn't authorize mounting an image. Generations published by a restore or restore alias carry no checkpoint because no helper saved them; Chopin records them only when they match an accepted saved point's exact content and retains that point's signer.

## Helper key proof

A helper proves possession of the private key named in a `register-key` challenge by signing the 25-byte UTF-8 domain `chopin-pool-key-proof/v1\n` (including the trailing line feed) followed by the decoded `payload` bytes of the challenge envelope. It returns the 64-byte Ed25519 signature in unpadded base64url.

This proof isn't an envelope and can't sign a pool object. The server verifies the server-issued challenge first, then verifies the proof using the full public key inside that challenge. See [Pair Azure pool machines](pool-image-pairing.md).

## Rotate a key

Because verifiers trust a set of public keys, rotate a signing key without downtime:

1. Add the new public key to every verifier's trusted set.
2. Switch the signer to the new key.
3. After the last object signed with the old key expires, remove the old key from every trusted set.

## Test vectors

`apps/server/src/experiments/pool-signed.vectors.json` contains test vectors for other implementations. Its keys are published test keys; never use them in production. It includes the following fields:

- `signingKey` and `otherKey`: Two Ed25519 keys in PKCS#8 PEM format with their raw public keys and key IDs.
- `now`: The reference timestamp for verification.
- `keyProof`: The domain, public key, challenge payload, and detached signature for a helper key proof.
- `valid`: Objects signed with `signingKey`, each with its fields, canonical payload, and deterministic Ed25519 envelope. Three `record` objects with `attachDisk` also specify how attach-disk handles their fields: `accepted` (with or without `guestBase`) or `malformed` (for a `guestBase` that isn't 64 lowercase hex characters despite a valid signature).
- `refused`: Envelopes that a verifier trusting `signingKey` alone refuses, each with its reason (`why`), an optional verification time differing from `now`, and optional notes. Several are signed by `signingKey` over non-canonical JSON, non-object payloads, or non-integer `expiresAt` values to catch verifiers that skip step 6 or step 8.

`apps/server/src/experiments/snapshot-checkpoint.vectors.json` contains `checkpoint` vectors signed with the same test keys (disk-only turn checkpoints and sleep checkpoints with memory). Each entry specifies the verdict for `expected` at `now`, trusting `helperKey` alone:

- `accept`: Accepted fields and `resumable` (whether a wake can resume the recorded memory image). Signing those fields with `signingKey` to expire at `expiresAt` reproduces the envelope byte for byte.
- `refuse`: Refusal reason (`why`): `bad-signature`, `unknown-key`, `malformed` (incomplete memory fields, unknown fields, or malformed values), or `other-document`.

Its `anchors` list checkpoints signed by a real pool image helper with its own key, verification time, record, and Chopin's verdict:

- A disk-only checkpoint (accepted).
- A legacy sleep checkpoint whose `compat` named a CPU model and whose `config` lacked `bytes` (refused as `malformed`; CPU profiles use the SHA-256 of features alone, and `config` requires both `digest` and `bytes`).
- A valid sleep checkpoint with memory (accepted and resumable).

Chopin's canonical JSON of each anchor's fields matches its payload byte for byte.

## Shared corpus

`apps/server/src/experiments/pool-signed.corpus.json` contains 500 envelopes that every verifier must decide identically. Run it in your implementation's test suite and copy the file byte for byte when it changes. It includes the following fields:

- `trustedKeys`: The single published test signing key to trust.
- `now`: The verification timestamp.
- `cases`: Each envelope as raw JSON text, with its verdict for both `record` and `pair` (either a refusal reason or the accepted `expiresAt` and fields).

The corpus exercises every refusal reason and boundary on size, depth, encoding, and expiry. Lone surrogates appear only as `\uXXXX` escapes inside envelope text so the corpus file itself stays well-formed Unicode.

## What's next

- To pair pool machines and register helper keys, see [Pair Azure pool machines for snapshot images](pool-image-pairing.md).
- To build and attest repository bases, see [Build repository bases on pool builders](pool-image-bases.md).
