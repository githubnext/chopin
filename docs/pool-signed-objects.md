# Pool signed objects

This reference is for people who implement a verifier or a signer of the pool signed objects of Chopin. An example is the privileged image helper of a pool machine. It describes the envelope, the signing and verification steps, the purposes, key rotation, and test vectors. It does not describe what the fields of each purpose mean to the operation that uses them. The own documentation of each operation covers that.

The reference implementation is in `apps/server/src/experiments/pool-signed.ts`, and the test vectors are in `apps/server/src/experiments/pool-signed.vectors.json`.

## Terms

This page uses the following terms:

- **Signed object:** A set of fields, with a purpose and an expiry, signed with Ed25519.
- **Envelope:** A signed object on the wire, as a JSON object with four fields.
- **Canonical JSON:** JSON with object keys sorted by UTF-16 code units, with no whitespace, and with safe integers only. These rules apply:
  - Strings use the escapes of `JSON.stringify` in ECMAScript. Only `"`, `\`, and control characters are escaped, so `"n"` is never written `"\u006e"`.
  - Strings and keys must be well-formed Unicode, with no lone surrogates.
- **Key ID:** The first 16 lowercase hex digits of the SHA-256 hash of the 32 raw bytes of an Ed25519 public key.
- **Depth:** The nesting depth of a payload. The top-level payload object is depth 1, and each nested object or array adds 1. The maximum depth is 32.

## Envelope

An envelope is a JSON object with exactly the following four fields:

| Field       | Value                                                                                                           |
| ----------- | --------------------------------------------------------------------------------------------------------------- |
| `v`         | `1`                                                                                                             |
| `keyId`     | The key ID of the public key that verifies the signature.                                                       |
| `payload`   | The unpadded base64url encoding of the canonical JSON of the signed object, in UTF-8.                           |
| `signature` | The unpadded base64url encoding of the Ed25519 signature over the domain string, followed by the payload bytes. |

The payload is a JSON object that holds the fields of the operation, plus the following two necessary fields:

| Field       | Value                                                                                   |
| ----------- | --------------------------------------------------------------------------------------- |
| `purpose`   | What the object is for. See [Purposes](#purposes).                                      |
| `expiresAt` | When the object stops to be valid, in milliseconds since the Unix epoch, as an integer. |

The domain string is 29 bytes: the 28 ASCII bytes `chopin-pool-signed-object/v1`, followed by a line feed (`\n`). Each signature covers it, so that a signature made for this format verifies in no other place.

An envelope is 16 KiB (16,384 bytes) of UTF-8 JSON at most.

## Purposes

Each operation accepts one purpose, and refuses objects signed for each other purpose. The following table lists all purposes:

| Purpose         | Signed by | For                                                                     |
| --------------- | --------- | ----------------------------------------------------------------------- |
| `pair`          | Chopin    | The challenge that a pool machine answers when it pairs.                |
| `register-key`  | Chopin    | The challenge that binds the helper key of a machine to that machine.   |
| `record`        | Chopin    | The expected digest of a saved generation, or of a prepared base image. |
| `builder-lease` | Chopin    | The lease of a machine to build the base of one repository.             |
| `checkpoint`    | A helper  | The digest of a saved generation.                                       |
| `base`          | A helper  | The digest of the base of a repository.                                 |

For the fields of `builder-lease` and `base`, see [Build repository bases on pool builders](pool-image-bases.md).

## Sign an object

To sign an object, do these steps:

1. Build the payload object from the fields of the operation, plus `purpose` and `expiresAt`. The fields of the operation must not include `purpose` or `expiresAt`.
2. Serialize the payload as canonical UTF-8 JSON. Refuse floats, integers outside ±(2^53 − 1), `undefined` values, lone surrogates, and payloads deeper than 32 levels.
3. With the Ed25519 private key, sign the domain string followed by those payload bytes.
4. Write the envelope with `v: 1`, `keyId`, and unpadded base64url strings for `payload` and `signature`.

## Verify an object

To verify an envelope against a set of trusted public keys, for one purpose, at the current time, do these checks in sequence. Stop at the first failure, and refuse the object with the reason in parentheses:

1. If the envelope comes as text, verify that it is 16 KiB at most in UTF-8 (`too-large`). Then parse it (`malformed`).
2. Verify that it is an object with exactly `v`, `keyId`, `payload`, and `signature` (`malformed`). `v` is `1`, `keyId` is 16 lowercase hex digits, and `payload` and `signature` are strings. Verify that the serialized JSON with four fields is 16 KiB at most in UTF-8 (`too-large`).
3. Decode `payload` and `signature` from base64url (`malformed`). Make sure that each is the canonical unpadded base64url encoding of its bytes, and that `signature` is 64 bytes. Encode the decoded bytes again and compare, so that lenient decoders do not accept trailing characters that are not canonical.
4. Find the trusted key whose calculated ID is equal to `keyId` (`unknown-key`). Always calculate the ID of each trusted key yourself. Do not take it from the configuration.
5. Verify the Ed25519 signature over the domain string, followed by the decoded payload bytes (`bad-signature`). Never parse the payload before this step succeeds.
6. Parse the payload as a JSON object (`malformed`). Verify that it is 32 levels deep at most, and that its exact bytes are equal to its canonical JSON. If it is deeper, or its bytes are not canonical, the reason is also `malformed`. This refuses whitespace, keys that are out of sequence or repeated, and integers that are not canonical, for example `2e3`. The depth cap keeps implementations with different parser limits in agreement.
7. Verify that `purpose` is equal to the expected purpose (`wrong-purpose`).
8. Verify that `expiresAt` is a safe integer (`malformed`), and that the current time is strictly before `expiresAt` (`expired`). A current time that is not finite also gives `expired`.

The fields of the operation are the payload fields other than `purpose` and `expiresAt`.

Steps 3 and 6 make sure that each payload byte sequence and each signature byte sequence has one text encoding. They do not make signatures unique. These rules apply:

- A person who holds the private key can make a different valid signature over the same payload.
- The whitespace or the field sequence of the envelope JSON can change.

As a result, never identify an object by its envelope text or its signature.

Verification is stateless, so a verified object can be used again until it expires. A one-time operation, such as a pairing challenge, must do these things:

- Include its own nonce or lease ID in the signed fields.
- Keep the accepted values until they expire.
- Limit how far ahead `expiresAt` can be.

## Trust the right keys

A verifier trusts only the keys allowed for the purpose that it checks:

- **`pair`, `register-key`, `record`, and `builder-lease`:** The pool signing keys of Chopin.
- **`checkpoint` and `base`:** Only the helper key registered for the specific machine that the object must come from. Never a set shared across machines, and never the keys of Chopin.

Supply each trusted key as 32 raw bytes, in canonical unpadded base64url. Refuse other formats. These rules apply:

- Verifiers also refuse public keys that are not valid, which no key pair can make. These are point encodings that are not canonical (y coordinate ≥ 2^255 − 19), and points of small order. Such keys can accept forged signatures without a private key.
- Trust a helper key only after its machine signs a challenge with it.
- Store the full key, not only its ID.

## Records a helper uses to restore files

Chopin issues a `record` for one receiving helper key, which expires within five minutes. The following table lists the fields that each operation reads, in addition to `purpose` and `expiresAt`:

| Operation             | Fields in addition to `purpose` and `expiresAt`                                  |
| --------------------- | -------------------------------------------------------------------------------- |
| Attach a saved image  | `document`, `generation`, `digest`, `helperKeyId`, `guestBase`\*, `attested`\*\* |
| Adopt a prepared base | `baseId`, `digest`, `helperKeyId`                                                |

\* Included only when the base of the image has a guest base.\
\*\* Included only when the wake resumes a saved memory image.

These formats and rules apply to the fields of `record`:

- **`generation`:** A nonnegative integer. `0` names the first image, before the first save.
- **`digest`:** 64 lowercase hexadecimal characters.
- **`helperKeyId`:** The key ID of the registered key of the receiving helper.
- **`guestBase`:** 64 lowercase hexadecimal characters that name the pool image digest of the guest base, which the builder of the base attested. These rules apply:
  - Chopin copies it without changes into each generation record on chains made from that base.
  - Each Windows base has one. Chopin refuses to sign records for a Windows base without `guestBase`, so that base must be built again. After Windows pool machines support snapshot images, the refusal is `409 guest-base-missing`. Until then, it is `404 snapshot-unsupported-os`.
  - Linux bases made in place omit `guestBase`.
- **`attested`:** An optional memory-resume object, copied exactly from the signed checkpoint of the helper (`document`, `terminal`, `parent`, `memory`, `state`, `config`, and `compat`). The helper refuses to restore memory unless `attested.document` matches `document` and `attested.terminal` is `true`. Then it verifies each file against its digest and its size in bytes.

### Checkpoints

A helper signs a `checkpoint` to attest a saved generation. These fields are in each checkpoint:

- `document`, `chain`, a positive integer `generation`, `baseId`, a `digest` of 64 lowercase hex characters, and `turn`. `chain` is the save history that Chopin assigns. A reset of the Planner assigns a new chain, so that older checkpoints cannot write to it.
- `copyOf`: Necessary for a fork copier, and omitted on each other checkpoint. For a fork copier, it is the exact attestation fingerprint of the saved point that it copied, 64 lowercase hex characters. Chopin refuses each checkpoint whose `copyOf` does not match the expected value: present and equal for a fork copy, and absent in other cases.

A sleep checkpoint that saves memory also has all six memory fields together, or none of them:

- `memory`, `state`, and `config`: each `{ "digest": HEX64, "bytes": POSITIVE_INT }`.
- `parent`: a positive integer generation, or `null`.
- `compat`: the build profile of the runner, with exact keys and value types:
  - `cpuFeatures`: a SHA-256 of 64 lowercase hex characters, or `null`.
  - `vmm`: a SHA-256 of 64 lowercase hex characters.
  - `snapshotFormat`: a nonnegative integer.
  - `firmware`: a SHA-256 of 64 lowercase hex characters.
  - `toolsDisk`: a SHA-256 of 64 lowercase hex characters, or `null`.
  - `devices`: a SHA-256 of 64 lowercase hex characters.
  - `memoryBytes`: a positive integer.
- `terminal`: a boolean. `true` shows that the VM never ran after the save.

Chopin enforces these rules when it records a checkpoint:

- **Expiry and clock skew:** The helper signs checkpoints to expire 400 days after the signing. Chopin accepts an `expiresAt` up to 400 days and 5 minutes ahead of its own clock. This allows a helper clock that is up to 5 minutes fast. Chopin refuses expired checkpoints, with no grace period.
- **Lease and manifest verification:** Chopin records a generation only for a turn that it granted to the lease of that machine. Before the record, Chopin reads the manifest of the generation from the snapshot store with a read-only credential, and stores its SHA-256 hash. Later reads, for example for a restore alias, must match that hash.
- **Scope and restores:** The expiry of a checkpoint does not expire the stored generation. These rules apply:
  - A revocation of the signer of a generation blocks restores from it. It does not delete the data.
  - The cleanup deletes the data of old chains and of deleted documents.
  - A checkpoint attests a save. It does not authorize the mount of an image.
  - Generations that a restore or a restore alias publishes have no checkpoint, because no helper saved them.
  - Chopin records them only when they match the exact content of an accepted saved point. It keeps the signer of that point.

## Helper key proof

A helper proves that it holds the private key that a `register-key` challenge names. It signs the 25-byte UTF-8 domain `chopin-pool-key-proof/v1\n`, with the trailing line feed, followed by the decoded `payload` bytes of the challenge envelope. It returns the 64-byte Ed25519 signature in unpadded base64url.

This proof is not an envelope, and cannot sign a pool object. The server first verifies the challenge that it issued. Then it verifies the proof with the full public key in that challenge. See [Pair Azure pool machines](pool-image-pairing.md).

## Rotate a key

This procedure is for verifiers that you can configure with overlapping trust. The pairing endpoints of Chopin check challenges only with the current server signing key, so for them a key rotation is not live. For a verifier that trusts a set of public keys, rotate a signing key without downtime:

1. Add the new public key to the trusted set of each verifier.
2. Change the signer to the new key.
3. After the last object signed with the old key expires, remove the old key from each trusted set.

## Test vectors

`apps/server/src/experiments/pool-signed.vectors.json` contains test vectors for other implementations. Its keys are published test keys. Never use them in production. It includes the following fields:

- `signingKey` and `otherKey`: Two Ed25519 keys in PKCS#8 PEM format, with their raw public keys and key IDs.
- `now`: The reference timestamp for verification.
- `keyProof`: The domain, the public key, the challenge payload, and the detached signature for a helper key proof.
- `valid`: Objects signed with `signingKey`, each with its fields, its canonical payload, and its deterministic Ed25519 envelope. Three `record` objects with `attachDisk` also tell how attach-disk handles their fields. The result is `accepted` (with or without `guestBase`), or `malformed`. `malformed` is for a `guestBase` that is not 64 lowercase hex characters, with a valid signature.
- `refused`: Envelopes that a verifier that trusts only `signingKey` refuses. Each has its reason (`why`), an optional verification time that is different from `now`, and optional notes. `signingKey` signs some of them over JSON that is not canonical, payloads that are not objects, or `expiresAt` values that are not integers. These find verifiers that skip step 6 or step 8.

`apps/server/src/experiments/snapshot-checkpoint.vectors.json` contains `checkpoint` vectors signed with the same test keys: turn checkpoints with only the disk, and sleep checkpoints with memory. Each entry gives the verdict for `expected` at `now`, with trust only in `helperKey`:

- `accept`: The accepted fields, and `resumable` (whether a wake can resume the recorded memory image). If you sign those fields with `signingKey` to expire at `expiresAt`, you make the envelope again, byte for byte.
- `refuse`: The refusal reason (`why`): `bad-signature`, `unknown-key`, `malformed` (incomplete memory fields, unknown fields, or values that are not correct), or `other-document`.

Its `anchors` list checkpoints that a real pool image helper signed with its own key. Each has a verification time, a record, and the verdict of Chopin:

- A checkpoint with only the disk (accepted).
- A legacy sleep checkpoint whose `compat` named a CPU model, and whose `config` did not have `bytes`. Chopin refuses it as `malformed`. CPU profiles use only the SHA-256 of the features, and `config` needs both `digest` and `bytes`.
- A valid sleep checkpoint with memory (accepted and resumable).

The canonical JSON of Chopin of the fields of each anchor matches its payload byte for byte.

## Shared corpus

`apps/server/src/experiments/pool-signed.corpus.json` contains 500 envelopes that each verifier must decide in the same way. Run it in the test suite of your implementation. When it changes, copy the file byte for byte. It includes the following fields:

- `trustedKeys`: The one published test signing key to trust.
- `now`: The verification timestamp.
- `cases`: Each envelope as raw JSON text, with its verdict for both `record` and `pair`. The verdict is a refusal reason, or the accepted `expiresAt` and fields.

The corpus tests each refusal reason, and each limit on size, depth, encoding, and expiry. Lone surrogates show only as `\uXXXX` escapes in the envelope text. As a result, the corpus file itself stays well-formed Unicode.

<a id="whats-next"></a>

## Next steps

- To pair pool machines and register helper keys, see [Pair Azure pool machines for snapshot images](pool-image-pairing.md).
- To build and attest repository bases, see [Build repository bases on pool builders](pool-image-bases.md).
