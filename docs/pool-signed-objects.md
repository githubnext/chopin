# Pool signed objects

This reference is for anyone who implements a verifier or signer of Chopin's pool signed objects, such as a pool
machine's privileged image helper. It describes the envelope, how to sign and verify one, the purposes, key rotation,
and the test vectors. It doesn't describe what each purpose's fields mean to the operation that uses them; each
operation's own documentation does.

The implementation is `apps/server/src/experiments/pool-signed.ts`, and the test vectors are
`apps/server/src/experiments/pool-signed.vectors.json`.

## Terms

This page uses the following terms:

- **Signed object:** a set of fields, with a purpose and an expiry, signed with Ed25519.
- **Envelope:** a signed object as it travels, a JSON object with four fields.
- **Canonical JSON:** JSON with object keys sorted by their UTF-16 code units, no whitespace, and integers only.
  Strings are written as ECMAScript's `JSON.stringify` writes them: only `"`, `\`, and control characters are
  escaped, so `"n"` is never written `"\u006e"`. Strings and keys are well-formed Unicode: one with a lone
  surrogate can't be signed and is refused.
- **Key ID:** the first 16 hex digits of the SHA-256 of an Ed25519 public key's 32 raw bytes, in lowercase.
- **Depth:** how deep a payload nests. The payload object is depth 1, and each object or array inside it adds 1. A
  payload is at most 32 deep.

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

The domain string is 29 bytes: the 28 ASCII bytes `chopin-pool-signed-object/v1`, then a line feed (`\n`). Every signature
covers it, so a signature made for this format verifies nowhere else.

An envelope is at most 16 KiB (16,384 bytes) of JSON, counted in UTF-8.

## Purposes

Each operation accepts exactly one purpose and refuses an object signed for any other:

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

1. Make the payload object: the operation's fields, plus `purpose` and `expiresAt`. The fields must not include
   `purpose` or `expiresAt` themselves.
2. Serialize the payload as canonical JSON, in UTF-8. Refuse floats, integers outside ±(2^53 − 1), undefined values,
   lone surrogates, and a payload more than 32 deep.
3. Sign the domain string followed by those bytes with the Ed25519 private key.
4. Write the envelope: `v` is `1`, `keyId` is the key's ID, and `payload` and `signature` are base64url without
   padding.

## Verify an object

To verify an envelope against a set of trusted public keys, for one purpose, at the current time, follow these steps.
Stop at the first step that fails, and refuse the object for the reason in brackets:

1. If the envelope arrives as text, check that it's at most 16 KiB in UTF-8 (`too-large`), and parse it (`malformed`).
2. Check that it's an object with exactly `v`, `keyId`, `payload`, and `signature`, that `v` is `1`, that `keyId` is
   16 lowercase hex digits, and that `payload` and `signature` are strings (`malformed`). Then check that its JSON,
   with those four fields, is at most 16 KiB in UTF-8 (`too-large`).
3. Decode `payload` and `signature` from base64url, and check that each is the one base64url encoding of its bytes,
   without padding, and that the signature is 64 bytes (`malformed`). Re-encode the decoded bytes and compare: a
   lenient decoder accepts other strings for the same bytes, such as one with an extra character.
4. Find the trusted key whose ID is `keyId` (`unknown-key`). Compute each trusted key's ID yourself; never take it
   from configuration.
5. Verify the signature over the domain string followed by the payload's decoded bytes (`bad-signature`). Don't parse
   the payload before this step succeeds.
6. Parse the payload as a JSON object, and check that it's at most 32 deep and that its bytes are its own canonical
   JSON (`malformed`). This refuses a payload with whitespace, keys out of order, a key twice, or a number that isn't
   an integer as written, such as `2e3`. The depth limit keeps implementations whose parsers stop at different depths
   in agreement.
7. Check that `purpose` is the one the operation accepts (`wrong-purpose`).
8. Check that `expiresAt` is an integer (`malformed`), and that the current time is before it (`expired`).

The object's fields are then the payload's fields other than `purpose` and `expiresAt`.

Steps 3 and 6 make each payload's bytes, and each signature's bytes, one string. They don't make a signature unique:
whoever holds a key can sign the same payload again and get other valid signature bytes. The envelope's own JSON text
can also differ, in spaces or field order. So never recognize an object by its envelope or its signature.

A verified object can be presented again until it expires: verification doesn't remember what it accepted. An
operation that must happen once, such as a pairing challenge, puts its own nonce or lease ID in the signed fields,
keeps the ones it has accepted until they expire, and limits how far ahead `expiresAt` may be.

## Trust the right keys

A verifier trusts only the keys allowed to sign the purpose it checks:

- **`pair`, `register-key`, `record`, and `builder-lease`:** Chopin's pool signing keys.
- **`checkpoint` and `base`:** the one helper key registered for the machine the object must come from. Never a set
  shared with other machines, and never Chopin's keys.

A trusted key is given as its 32 raw bytes in canonical base64url without padding; other text is refused. A verifier
also refuses to trust a key that no key pair can have: a public key whose encoding isn't canonical (its
y coordinate is at least the field prime, 2^255 − 19) or whose point has small order. A signature check with such a
key can accept a signature made without a private key. A helper key is trusted only after its machine signs a
challenge with it, and the whole key is kept, not only its ID.

## Records a helper uses to restore files

Chopin issues a `record` for one receiving helper key. It expires within five minutes. Each operation reads a different, exact set of fields:

| Operation             | Fields in addition to `purpose` and `expiresAt`                  |
| --------------------- | ---------------------------------------------------------------- |
| Attach a saved image  | `document`, `generation`, `digest`, `helperKeyId`, `guestBase`\* |
| Adopt a prepared base | `baseId`, `digest`, `helperKeyId`                                |

\* Only when the image's base has one.

`generation` is a nonnegative integer. Zero names the initial image before the first save. `digest` contains 64 lowercase hexadecimal characters, and `helperKeyId` names the receiving helper's registered key.

`guestBase` is the pool image digest of the guest base the image's base was made from, in 64 lowercase hexadecimal characters, as the base's builder attested it. Chopin copies it unchanged from the base into the record for every generation of a chain made from that base. A Windows base always has one. Chopin signs no record for a Windows base recorded without one, and such a base must be built again. Once Windows pool machines take snapshot images, such a wake is refused with `409 guest-base-missing`; until then, a Windows pool machine's wake is refused earlier with `404 snapshot-unsupported-os`. A Linux base made in place has none, and its records leave the field out.

A `checkpoint` names the `document`, `chain`, positive `generation`, `baseId`, `digest`, and `turn`. The helper signs it. The `chain` field names the save history assigned by Chopin. Resetting the Planner gives it a different chain, so a checkpoint from before the reset can't save to the new history. The helper signs a checkpoint to expire 400 days after it signs. When accepting a save or recovering an unrecorded generation, Chopin compares `expiresAt` with its own clock: it accepts an `expiresAt` no more than 400 days and 5 minutes ahead, which allows for a helper clock that runs up to 5 minutes fast. It refuses an expired checkpoint; the allowance adds no time after the stated expiry. A recorded generation stays available unless Chopin revokes its signer. Chopin records a new generation only for a turn it gave that machine's lease. Before it records one, Chopin reads the generation's manifest from the snapshot store by its snapshot ID, with a read-only credential, and keeps the SHA-256 of those exact bytes. A later read of that manifest, such as for a restore alias, must match the kept hash. A checkpoint attests a save; it isn't permission to mount an image. A generation that a restore or a restore alias publishes carries no checkpoint, because no helper saved it: Chopin records it only where it holds exactly the content of a saved point Chopin accepted, and keeps that saved point's signer.

## Helper key proof

A helper proves it holds the private key named in a `register-key` challenge. It signs the 25-byte UTF-8 string
`chopin-pool-key-proof/v1\n` (including the final line feed), followed by the exact bytes obtained by decoding the
challenge envelope's `payload`. It returns the 64-byte Ed25519 signature in base64url without padding. The proof is
not an envelope and cannot sign a pool object. The server first verifies the server's challenge, then verifies the
proof with the full public key in that challenge. See [Pair Azure pool machines](pool-image-pairing.md).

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
- `keyProof`: the domain, public key, challenge payload, and detached signature for a helper key proof;
- `valid`: objects signed with `signingKey`, each with its fields, its canonical payload, and its envelope. Ed25519
  signatures are deterministic, so signing the same fields gives the same envelope byte for byte. Three `record`
  objects, those with `attachDisk`, also say how a helper's attach-disk takes their fields: `accepted`, with or
  without `guestBase`, or `malformed`, for a `guestBase` that isn't 64 lowercase hexadecimal characters though the
  signature verifies;
- `refused`: envelopes that a verifier trusting `signingKey` alone refuses, each with the reason (`why`), the time
  to verify at, if it differs from `now`, and sometimes a `note` saying what's wrong with it. Some are signed by
  `signingKey` over a payload that isn't canonical JSON, isn't a JSON object, or has no integer `expiresAt`, so a
  verifier that skips step 6 or step 8 accepts them.

`apps/server/src/experiments/snapshot-checkpoint.vectors.json` holds vectors for a `checkpoint`, signed with the same
test keys: the disk fields alone, as at a turn's end, or with the memory set a sleep checkpoint adds. Each has the
verdict for the record `expected` at `now`, trusting `helperKey` alone:

- `accept`, with the fields, and `resumable`, whether a wake may resume the memory image it records. Signing the
  fields with `signingKey` to expire at `expiresAt` gives the envelope byte for byte;
- `refuse`, with the reason (`why`): `bad-signature` or `unknown-key` from the envelope, `malformed` for fields
  that aren't the disk fields alone or with the whole memory set, an unknown field, or a value of the wrong form,
  and `other-document` for another document's checkpoint.

Its `anchors` are checkpoints a pool image helper signed with its own key, each with that key, the time to verify at,
its record, and Chopin's verdict on it, as for the vectors:

- a disk-only checkpoint, accepted;
- a sleep checkpoint with its memory from a helper whose `compat` still named a CPU model and whose `config` had no
  `bytes`, refused as `malformed`: a CPU profile is named by the SHA-256 of its features alone, and `config` names its
  file's digest and size;
- a sleep checkpoint with its memory from a current helper, accepted and resumable.

Chopin's canonical JSON of their fields is their payload byte for byte.

## Shared corpus

`apps/server/src/experiments/pool-signed.corpus.json` holds 500 envelopes that every verifier must decide the same
way. Run it in your implementation's tests, and copy the file byte for byte when it changes. It contains:

- `trustedKeys`: the one key to trust, the published test signing key;
- `now`: the time at which to verify;
- `cases`: each envelope as the JSON text a verifier reads, with its verdict for the purposes `record` and `pair`.
  A verdict is a refusal reason, or the `expiresAt` and fields the verifier accepts.

The cases cover every refusal reason and the limits on size, depth, encoding, and expiry. A lone surrogate appears
only as a `\uXXXX` escape inside an envelope's text, so the file itself is well-formed Unicode.
