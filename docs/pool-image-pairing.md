# Pair Azure pool machines for snapshot images

If you operate an Azure pool or implement a pool connector, use this guide to pair a VM and register its privileged helper's signing key. **Image snapshots support Linux pool machines only.** Windows pairs as before without a helper or an image key. Pairing doesn't configure snapshot storage or write a snapshot.

## Before you begin

Complete these prerequisites before enabling snapshot pairing:

- Configure [Azure managed-identity pairing](chopin-cli.md#server-configuration-and-pool-api).
- Set `CHOPIN_OPERATORS` so an operator can issue the scaler's bearer token.
- Deploy a scaler that can register Linux VM identities from Azure inventory.
- Give each Linux connector its expected Azure Resource Manager (ARM) resource ID during provisioning.
- Keep the server clocks synchronized so Azure documents arrive within the allowed time difference.
- Restrict Instance Metadata Service (IMDS) access to the privileged helper.
- Restrict who can invoke the helper.
- Install OpenSSL and the operating system's certificate authority (CA) certificates on the server. The runtime image already includes both.

## Enable pairing

1. Create a private Ed25519 key in PKCS#8 PEM format on the server:

   ```sh
   (umask 077 && openssl genpkey -algorithm ED25519 -out pool-signing.pem)
   ```

2. Set `POOL_SIGNING_KEY` to the contents of `pool-signing.pem` in every server slot's secret environment. Don't put the private key in the pool image.
3. Export the public key as 32 raw bytes in base64url without padding. Run this command on the host that holds `pool-signing.pem`:

   ```sh
   openssl pkey -in pool-signing.pem -pubout -outform DER \
     | tail -c 32 | openssl base64 -A | tr '+/' '-_' | tr -d '='
   ```

   The output is a 43-character public key.

4. Put only that public key in the pool image.
5. After you deploy compatible pool images, set `SNAPSHOT_IMAGES=on`.
6. Confirm that each server slot returns `snapshotImages: true` and `snapshotImagesOs: ["linux"]` from `GET /api/connector/version`.

Before the connector tries to pair, follow [Scaler registration](#scaler-registration).

The setting defaults to off, including on upgrade. When it's off, Chopin doesn't advertise the feature, the new routes return `404`, and existing pairing works as before. Operator one-time keys still pair VMs, but those machines can't register a snapshot key.

The database migration runs even with pairing off. A server build that doesn't recognize `080_snapshot_pairing` can't start against an upgraded database.

## Scaler registration

When the server advertises Linux image snapshots, the scaler registers each Linux VM before it pairs. It doesn't register Windows VMs through this endpoint. Use the existing scaler bearer token. Read both values from the Azure inventory, not from the connector: send `{ "resourceId": armId, "vmId": uuid }` to `PUT /api/pool/attestations/mappings`. The server returns `204` for a new mapping or a repeat while the mapping is still unused. It returns `409` if the resource or UUID can't be registered again. Chopin consumes the mapping at pairing and never reuses a UUID it has consumed or removed.

Before deleting a Linux VM, send the same body to `DELETE /api/pool/attestations/mappings` and wait for `204`. If the VM has a paired machine that is still live, removal returns `409`; retire that machine through the pool API before removing the mapping. Removal keeps a permanent record of the UUID so a later scaler run can't register it again, even under a different resource ID.

For legacy Windows VMs, send `{ "resourceId": armId, "os": "windows" }` to `POST /api/pool/attestations/fence` with the scaler bearer token before deleting the VM. Wait for `204`; a live machine returns `409`. A Windows name fence is permanent. Flexible scale sets use fresh resource paths for replacement VMs, so the scaler doesn't lift these fences. Chopin refuses a name fence for a known Linux mapping.

For Linux, UUID removal replaces name fencing. To supersede a name fence recorded before this protocol, send `createdAt` on the mapping `PUT`, from the VM's `properties.timeCreated` in Azure inventory. Use an ISO 8601 UTC timestamp, such as `2026-01-01T12:00:00Z`. The VM must have been created strictly after the fence, or after the machine's revocation if it paired without a UUID. Chopin refuses malformed timestamps and timestamps more than 30 seconds ahead of its clock. It also refuses a burned UUID, regardless of the timestamp. You can omit `createdAt` when the resource has no legacy fence.

## Connector protocol

The connector uses this protocol only when the server advertises `snapshotImages: true` and lists its operating system in `snapshotImagesOs`. The connector sends its usual protocol headers on every call. Challenges use the [pool signed-object format](pool-signed-objects.md). Each challenge contains a 10-digit decimal `nonce` string; preserve any leading zeros. Each challenge expires within five minutes. Make the following requests in order:

| Step                       | Request                                                                                                   | Result                                                                                                                |
| -------------------------- | --------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| 1. Get a pairing challenge | `POST /api/connector/pair-challenges` with the provisioned `resourceId`                                   | `{ "challenge": envelope }`. The signed purpose is `pair`, and the signed `resourceId` names the VM's ARM resource.   |
| 2. Pair the VM             | `POST /api/connector/pairings` with `pool: true`, `attestation`, `challenge`, and `document`              | `{ "token": machineToken }`. The server saves the Azure `vmId` with the machine.                                      |
| 3. Get a key challenge     | `POST /api/connector/register-key-challenges` with the machine bearer token and `publicKey`               | `{ "challenge": envelope }`. The signed purpose is `register-key`; it includes `machineId` and the exact `publicKey`. |
| 4. Register the key        | `POST /api/connector/register-key` with the machine bearer token and `challenge`, `document`, and `proof` | `204`. The server saves the helper's full public key.                                                                 |

The helper checks the server's challenge before contacting IMDS. For pairing, put the managed identity JSON Web Token in `attestation`. Put the Azure `{ "encoding": "pkcs7", "signature": "…" }` response in `document` without changing it. For key registration, `publicKey` is the helper's raw Ed25519 public key as base64url, without padding. The helper checks that the challenge names its own key and returns the detached `proof` in [Helper key proof](pool-signed-objects.md#helper-key-proof).

Chopin checks the managed identity token against the configured Azure resources. It verifies the signed document and builds the signer's certificate chain to an operating-system trust anchor. The runtime image supplies the CA roots from its `ca-certificates` package, including DigiCert Global Root G2. Chopin adds the Microsoft issuing and cross-signed intermediate certificates from its verified local bundle, never from links in a request. The signer must be a TLS server certificate for `metadata.azure.com` or one of its subdomains. Chopin doesn't check revocation through a certificate revocation list (CRL) or the Online Certificate Status Protocol (OCSP): it doesn't fetch network resources during verification. If chain validation fails, check the issuer and certificate fingerprints in the server log against [Azure Certificate Authority details](https://learn.microsoft.com/en-us/azure/security/fundamentals/azure-ca-details).

Chopin issues a pair challenge only for a resource with an unused scaler mapping. It doesn't write a reservation for a pair challenge. When pairing, Chopin matches the signed resource to the managed identity token and the Azure document's VM ID to the scaler's mapping. It records the nonce only if pairing succeeds.

If the mapping isn't ready, the server returns `503 attestation-not-registered` with `Retry-After: 60`. If the Azure document's timestamps differ by more than two minutes, the server returns `503 attestation-clock` with `Retry-After: 5`. Check server clock synchronization if this persists. After you have a complete proof, retry that same proof while the challenge is live. Don't ask the helper for a second proof. The two-minute tolerance doesn't extend the signed challenge's expiry.

Key registration checks that the document names the VM recorded at pairing and that the full key from the challenge verifies the helper's proof. PostgreSQL consumes the nonce and writes the result together, even when two server slots receive the same answer. A refused write doesn't let the requester change the key or VM named by an issued challenge.

Pair challenge lookups have a separate per-source limit: 1,000 requests in a burst, then 20 per second. The source is the transport peer, not a value supplied in a request header. Requests that share a reverse proxy also share that proxy's allowance. Authenticated key registration has its own budget: up to 2,000 in a burst per server slot, then 20 per second. Across slots, PostgreSQL allows at most 2,000 live key reservations. Each slot runs at most 16 document verifications at a time. A saturated server returns `429` or `503` with `Retry-After`; wait that long before retrying.

Pair nonces start with 0–4. Key registration nonces start with 5–9. Chopin keeps accepted pair nonces and all issued key registration nonces for six hours and five minutes after the challenge expires. Expired entries don't count against the live cap. At most about 150,000 key entries can age through this quarantine.

Register the key before the connector takes work. There is no re-enrollment after the first lease. If a leased machine tries either key registration request, Chopin revokes it and ends its work as it would for a lost VM. Before the first lease, a fresh proof for the same key can recover a lost `204` without changing the key. Use a new challenge for that retry; a consumed challenge never works again. Don't re-enroll when a connector with a registered key restarts after taking work.
