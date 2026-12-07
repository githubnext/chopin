# Pair Azure pool machines for snapshot images

If you operate an Azure pool or implement a pool connector, use this guide to pair a Linux VM and register its privileged helper's signing key. **Image snapshots support Linux pool machines only.** Windows pairs as before without a helper or an image key. Pairing doesn't configure snapshot storage or write a snapshot.

## Before you begin

Complete these prerequisites before enabling snapshot pairing:

- Configure [Azure managed-identity pairing](chopin-cli.md#server-configuration-and-pool-api).
- For Windows pools, set `CHOPIN_POOL_ATTESTATION_WINDOWS_RESOURCES` to a comma-separated list of Windows Flexible scale-set ARM IDs inside `CHOPIN_POOL_ATTESTATION_RESOURCES`:
  - Chopin checks the validated resource ID and the `SCALE_SET_HEX8` VM name (the scale-set name, an underscore, and 8 lowercase hex digits), not the connector's OS label.
  - Keep the list stable and exclude Linux sets. Limit VM creation in those resource groups to trusted operators and the scaler.
  - With this flag set, standalone Windows VMs can't use managed-identity pairing; use an operator one-time key instead. An empty list allows no Windows managed-identity pairing.
- Set `CHOPIN_OPERATORS` so an operator can issue the scaler's bearer token.
- Deploy a scaler that registers Linux VM identities from Azure inventory.
- Pass each Linux connector its expected Azure Resource Manager (ARM) resource ID during provisioning.
- Synchronize server clocks so Azure documents arrive within the allowed time difference.
- Restrict Instance Metadata Service (IMDS) access so only the privileged helper can reach IMDS directly.
- Restrict who can invoke the helper to authorized callers.
- Install OpenSSL and the operating system's certificate authority (CA) certificates on the server (included in the runtime image). Azure document verification uses its own bundled trust, not the operating system's CA list.

## Enable pairing

To generate the pool signing key and turn on snapshot pairing, follow these steps:

1. Create a private Ed25519 key in PKCS#8 PEM format on the server:

   ```sh
   (umask 077 && openssl genpkey -algorithm ED25519 -out pool-signing.pem)
   ```

2. Give every server slot the key through one of these settings in its secret environment (don't put the private key in the pool image):

   - **`POOL_SIGNING_KEY_FILE`:** Path to a copy of the key readable only by the server account. Use this when your environment file can't hold multiline values, such as `docker run --env-file`. Install the copy:

     ```sh
     sudo install -D -m 0600 -o SERVICE_USER \
       pool-signing.pem /etc/chopin/pool-signing.pem
     ```

     Replace `SERVICE_USER` with the Linux user running Chopin (`1000` for the Docker image's `bun` user), then set `POOL_SIGNING_KEY_FILE=/etc/chopin/pool-signing.pem`.

     In Docker, mount the file read-only so the container refuses to start if the file is missing (unlike `-v`, which creates an empty directory):

     ```sh
     docker run \
       --mount type=bind,source=/etc/chopin/pool-signing.pem,target=/run/secrets/pool-signing.pem,readonly \
       -e POOL_SIGNING_KEY_FILE=/run/secrets/pool-signing.pem ...
     ```

   - **`POOL_SIGNING_KEY`:** Inline contents of `pool-signing.pem`, for example in a Docker Compose `env_file` as a quoted multiline value.

   Set only one of these variables. If both are set or the server can't read the key, startup fails and names the setting to fix.

3. On the host that holds `pool-signing.pem`, export the public key as 32 raw bytes in unpadded base64url:

   ```sh
   openssl pkey -in pool-signing.pem -pubout -outform DER \
     | tail -c 32 | openssl base64 -A | tr '+/' '-_' | tr -d '='
   ```

   The output is a 43-character public key. If you installed a copy in step 2, delete the working copy with `rm pool-signing.pem`.

4. Put only that public key in the pool image.

5. Deploy pool images whose helper registers a key and reports its version as an `image:` label (see [Set up bases](pool-image-bases.md#set-up-bases)), then set `SNAPSHOT_IMAGES=on`.

6. Confirm that each server slot returns `snapshotImages: true` and `snapshotImagesOs: ["linux"]` from `GET /api/connector/version`.

Before a connector tries to pair, configure [Scaler registration](#scaler-registration).

`SNAPSHOT_IMAGES` defaults to `off`, including on upgrade. While it's off, Chopin doesn't advertise the feature, the snapshot pairing routes return `404`, and existing pairing works as before. Operator one-time keys still pair VMs, but those machines can't register a snapshot key.

The database migration (`080_snapshot_pairing`) runs even with pairing off. A server build that doesn't recognize it can't start against an upgraded database.

## Scaler registration

When the server advertises Linux image snapshots, the scaler registers each Linux VM before it pairs using the existing scaler bearer token. Don't register Windows VMs through this endpoint.

### Register a Linux VM

Read both values from Azure inventory, not from the connector, and send `{ "resourceId": ARM_ID, "vmId": VM_UUID }` to `PUT /api/pool/attestations/mappings`:

- Returns `204` for a new mapping or an identical repeat while the mapping is still unused.
- Returns `409` if the resource or UUID can't be registered again. Chopin consumes the mapping at pairing and never reuses a consumed or removed UUID.

For a VM in a Flexible scale set, also include `scaleSet` set to the VM's `virtualMachineScaleSet.id` from Azure Resource Manager:

```json
{
	"resourceId": "ARM_ID",
	"vmId": "VM_UUID",
	"scaleSet": "/subscriptions/SUB/resourceGroups/GROUP/providers/Microsoft.Compute/virtualMachineScaleSets/NAME"
}
```

Replace `ARM_ID`, `VM_UUID`, `SUB`, `GROUP`, and `NAME` with the VM's values from Azure inventory. The following rules govern `scaleSet`:

- Send `scaleSet` only when `GET /api/connector/version` returns `"poolVmScaleSet": true`. Older Chopin versions refuse it with `400 invalid-request`, which blocks pairing. Omit it for VMs outside a scale set.
- Chopin stores `scaleSet` lower-cased and treats a machine as a fork copier only when its stored value matches `POOL_COPIER_SCALE_SET`. A VM's name or connector labels never grant copier status.
- The first `PUT` locks `scaleSet` for that VM. Any repeat that changes, adds, or drops `scaleSet` — or any `PUT` for an already-paired or removed VM — returns `409 attestation-in-use` with no change and logs the resource ID, `vmId`, and reason. A non-scale-set value returns `400 invalid-request`.

### Remove a mapping or fence a legacy VM

- **Remove a Linux VM mapping:** Before deleting a Linux VM, send `{ "resourceId": ARM_ID, "vmId": VM_UUID }` to `DELETE /api/pool/attestations/mappings` and wait for `204`. If the VM still has a live paired machine, removal returns `409`; retire that machine through the pool API first. Removal permanently records the UUID so later scaler runs can't reuse it under any resource ID.
- **Revoked scaler tokens:** Chopin rechecks the scaler token inside every mapping write. After a token's revocation is stored, no mapping or removal sent with it takes effect.
- **Reused resource IDs:** When a new VM pairs at a revoked machine's resource ID, the revoked row retains its old path in `superseded_resource_id` so each resource ID belongs to one active row.
- **Fence a legacy Windows VM:** Before deleting a legacy Windows VM, send `{ "resourceId": ARM_ID, "os": "windows" }` to `POST /api/pool/attestations/fence` with the scaler token and wait for `204` (`409` if live). Chopin accepts fences only for configured Windows scale sets and refuses Linux resources. Fences are permanent because Flexible scale sets give replacement VMs fresh resource paths.
- **Supersede a legacy Linux name fence:** UUID removal replaces name fencing on Linux. To supersede an older name fence, include `createdAt` from the VM's `properties.timeCreated` in ISO 8601 UTC (such as `2026-01-01T12:00:00Z`) on the mapping `PUT`. The timestamp must be strictly after the fence (or after a UUID-less machine's revocation) and no more than 30 seconds ahead of Chopin's clock. Chopin still refuses burned UUIDs regardless of `createdAt`. Omit `createdAt` when no legacy fence exists.

## Pair a Linux pool VM on first boot

When the server advertises snapshot images for Linux, `chopin connect --attest` pairs through the pool image's privileged helper instead of reading Azure IMDS directly. Windows keeps its existing managed-identity pairing when only Linux snapshot images are advertised.

1. Before boot, configure the privileged helper with the pairing identity and audience, and stage [the pool image](chopin-cli.md#2-stage-the-image-chopin-init) with its socket:

   ```sh
   CHOPIN_URL=https://CHOPIN_HOST chopin init --agent atomic \
     --image-helper SOCKET_PATH
   ```

2. At first boot, pair the VM with its provisioned resource ID:

   ```sh
   chopin connect --attest AUDIENCE --capability size:8 \
     --pool-resource-id RESOURCE_ID --install-service
   ```

   Replace the following values:

   - `CHOPIN_HOST`: Your Chopin server's host.
   - `SOCKET_PATH`: The absolute path of the helper's Unix socket.
   - `AUDIENCE`: The Azure pairing audience, such as `https://management.azure.com/`.
   - `RESOURCE_ID`: The VM's full Azure resource ID from provisioning, not its name or UUID.

3. Confirm that the connection and installed service are active by running `chopin status`.

### Helper trust, timeouts, and exit codes

The connector enforces these checks when pairing:

- **Trusted helper socket:** When Chopin advertises snapshot images for this OS, `--image-helper` must point to a real path owned by root, accessible only to root and the socket's group, inside folders only root can modify. If the socket is missing or untrusted — or if Chopin's version endpoint can't be checked — `chopin connect` fails closed without reading IMDS, pairing, or touching the socket.
- **Snapshot images off:** If Chopin reports snapshot images off for this OS and the socket is stopped or absent, a prepared pool image pairs without the helper and records that choice in `machine.json`. Service restarts keep running without the helper or snapshot work (Chopin requires a registered helper key for snapshot leases and base builds). To enable snapshot images on an existing pool, replace helperless VMs so fresh VMs pair through the helper.
- **Helper timeout:** After the socket check passes, the connector waits up to 57 seconds for each helper response (or less if the challenge expires sooner). Give the helper service a longer start timeout, such as `TimeoutStartSec=60s`, so the connector reports stuck helpers itself. On timeout or unexpected close, `chopin connect` exits with code `1` and prints either the socket unit's log command (such as `journalctl -u NAME.socket -u 'NAME@*.service'`) or `systemctl list-sockets` to locate it.
- **Credential handling and key resumption:** The connector never logs or saves the Azure token or document. It saves the returned machine token and registers the helper key before opening a connection. If key confirmation is lost, the next `connect` resumes registration with a fresh challenge while the socket remains configured.

The following table lists `chopin connect` failure exit codes during snapshot pairing:

| Exit code | When it happens                                                                                                                                                                            | Next action                                      |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------ |
| `1`       | The helper couldn't read Azure metadata, timed out, closed early, or the pairing proof expired before confirmation.                                                                        | Retry on boot.                                   |
| `3`       | The helper reports an already-used pairing token, the server returns `409 attestation-in-use` after a lost response or gateway error, or key registration fails (leased or different key). | Stop retrying and let the scaler replace the VM. |

If a boot retry after an exit `1` reaches the helper and the helper reports an already-used token, the command stops with code `3`.

## Connector protocol

The connector uses this protocol only when `GET /api/connector/version` returns `snapshotImages: true` and includes its OS in `snapshotImagesOs`. Send the connector's standard protocol headers on every call. Challenges use the [pool signed-object format](pool-signed-objects.md), include a 10-digit decimal `nonce` string (preserve leading zeros), and expire within five minutes.

The following table lists the protocol requests in order:

| Step                       | Request                                                                                                   | Result                                                                                                                |
| -------------------------- | --------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| 1. Get a pairing challenge | `POST /api/connector/pair-challenges` with the provisioned `resourceId`                                   | `{ "challenge": envelope }`. The signed purpose is `pair`, and `resourceId` names the VM's ARM resource.              |
| 2. Pair the VM             | `POST /api/connector/pairings` with `pool: true`, `attestation`, `challenge`, and `document`              | `{ "token": machineToken }`. The server saves the Azure `vmId` with the machine.                                      |
| 3. Get a key challenge     | `POST /api/connector/register-key-challenges` with the machine bearer token and `publicKey`               | `{ "challenge": envelope }`. The signed purpose is `register-key`; it includes `machineId` and the exact `publicKey`. |
| 4. Register the key        | `POST /api/connector/register-key` with the machine bearer token and `challenge`, `document`, and `proof` | `204`. The server saves the helper's full public key.                                                                 |

### Proof validation and certificate pins

- **Helper inputs:** The helper validates the server's challenge before contacting IMDS. Put the managed-identity JSON Web Token in `attestation` and the raw Azure `{ "encoding": "pkcs7", "signature": "…" }` response in `document`. For key registration, `publicKey` is the helper's raw Ed25519 public key in unpadded base64url; the helper verifies the challenge names its own key and returns the detached `proof` described in [Helper key proof](pool-signed-objects.md#helper-key-proof).
- **Certificate pinning:** Chopin verifies the managed-identity token against configured Azure resources and checks that the document signer matches a pinned Microsoft issuing certificate chaining to a pinned Microsoft TLS G2 root. The OS trust store can't add an issuer. The signer must be a valid TLS server certificate for `metadata.azure.com` or a regional name under it. Chopin performs no network fetches, certificate revocation list (CRL) checks, or Online Certificate Status Protocol (OCSP) checks.
- **Unpinned issuer errors:** If pairing returns `attestation-issuer-unpinned`, compare the issuer and authority-key fingerprint in the server log against [Azure Certificate Authority details](https://learn.microsoft.com/en-us/azure/security/fundamentals/azure-ca-details). Update the verified issuer bundle and its SHA-256 fingerprints as described in [Rotate Azure IMDS certificate pins](self-hosting.md#rotate-azure-imds-certificate-pins) before retrying.

### Retries, clock skew, and refusal handling

- **Challenge eligibility:** A successful pair-challenge response confirms an unused scaler mapping without writing a reservation; refusals don't distinguish missing, fenced, and already-paired resources. At pairing, Chopin matches the signed resource to the managed-identity token, matches the document's VM ID to the scaler mapping, and records the nonce only on success.
- **Waiting for a challenge:** If the mapping isn't ready (`503 attestation-not-registered` with `Retry-After: 60`) or the server returns `429` or `503 attestation-busy`, the connector waits up to two minutes before calling the helper. The same `attestation-not-registered` refusal answers disallowed resource IDs and already-paired VMs (even one that never received its token). If the wait expires before a challenge arrives, `chopin connect` exits with code `1` and asks you to check the scaler log and server pool settings; the scaler replaces VMs that paired before.
- **Retrying a proof:** After obtaining a proof, the connector resends the same proof on network failures, timeouts, or HTTP `429`, `502`, `503`, or `504`, honoring `Retry-After` (seconds or GMT date such as `Sun, 06 Dec 2026 12:00:00 GMT`). It stops if `Retry-After` is unreadable or outlasts the challenge, never follows redirects (set `CHOPIN_URL` to the final HTTPS origin), and never asks the helper for a second proof.
- **Ambiguous gateway errors:** Because a `502`, `504`, or non-pre-pairing `503` (anything except `attestation-clock`, `attestation-busy`, or `attestation-not-registered`) might follow a completed pairing, a subsequent `409 attestation-in-use` causes exit code `3` so the scaler replaces the VM.
- **Clock skew:** If Azure document timestamps differ from the server clock by more than two minutes, Chopin returns `503 attestation-clock` with `Retry-After: 5`. Check server clock synchronization if this persists. The two-minute tolerance doesn't extend the signed challenge's expiry.
- **Key registration atomicity:** Key registration verifies that the document names the paired VM and that the challenge's full key verifies the proof. PostgreSQL consumes the nonce and writes the key atomically across slots, and refused writes never alter an issued challenge's key or VM. On `503 attestation-clock` or `503 attestation-busy`, the connector retries the same request while its challenge is live.
- **No re-enrollment after lease:** Register the key before taking work. If a leased machine calls either key-registration endpoint, Chopin revokes it and ends its work as for a lost VM. Before the first lease, a fresh challenge and proof for the same key can recover a lost `204` without changing the key (a consumed challenge never works again). Don't re-enroll when a connector with a registered key restarts after taking work.

### Rate limits and nonce retention

The following table lists per-slot and pool-wide limits during snapshot pairing:

| Resource                              | Limit                                                                                   | Overflow behavior                                             |
| ------------------------------------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| Pair-challenge signing (per slot)     | 1,000 burst, then 20/second (spent only on eligible resources)                          | `429` with `Retry-After`                                      |
| Public eligibility lookups (per slot) | Two concurrent lookups, 2-second timeout (caps usage at 2 of 10 PostgreSQL connections) | `503` with `Retry-After: 1` (excess requests skip PostgreSQL) |
| Key-challenge signing (per slot)      | 2,000 burst, then 20/second                                                             | `429` with `Retry-After`                                      |
| Unexpired key reservations (pool)     | 2,000 across slots (consumed entries count until original expiry); four per machine     | `429` with `Retry-After` for oldest reservation               |
| Document verifications (per slot)     | 16 concurrent                                                                           | `503` with `Retry-After`                                      |

Chopin doesn't rate-limit by reverse-proxy IP because that can group unrelated callers; apply per-client fairness at your ingress instead. Consuming a key challenge frees a slot for that machine, not for the pool-wide cap.

Pair nonces start with `0`–`4`; key-registration nonces start with `5`–`9`. Chopin retains accepted pair nonces and all issued key-registration nonces for six hours and five minutes after challenge expiry. Expired entries don't count against the live cap; at full issuance, about 150,000 key entries can age through the live window and quarantine.

## Prepare a pool image for repository base builds

To let a Linux pool machine build repository bases, stage its image with one `image:` capability label (using the VM image version, such as `image:2026.1205.1345`) and its snapshot settings:

```sh
CHOPIN_URL=https://CHOPIN_HOST chopin init --agent atomic \
  --capability image:IMAGE_VERSION \
  --snapshot-root SNAPSHOT_DISK \
  --image-helper HELPER_SOCKET \
  --snapshot-image-size 64GiB
```

Replace `CHOPIN_HOST` with your Chopin server's host, `IMAGE_VERSION` with the image's version, and `SNAPSHOT_DISK` and `HELPER_SOCKET` as described in the following table:

| Option                          | Value                                                                                                                                                                                                                                                                                                                             |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--snapshot-root SNAPSHOT_DISK` | The absolute path to the root-owned snapshot directory, with `images`, `exports`, and `staging` folders. The connector's user must be able to write to `staging`. Install the snapshot engine's launcher at `SNAPSHOT_DISK/engine/bin/atomic` and that release's packages in `SNAPSHOT_DISK/engine/node_modules`, all root-owned. |
| `--image-helper HELPER_SOCKET`  | The absolute path to the image helper's Unix socket.                                                                                                                                                                                                                                                                              |
| `--snapshot-image-size SIZE`    | The size of the base image, in bytes or GiB, such as `64GiB`: at least 1 GiB and a multiple of 4096 bytes.                                                                                                                                                                                                                        |

`chopin init` saves these settings with the image's other options so `chopin connect` and its service reuse them. See [The snapshot disk](chopin-cli.md#the-snapshot-disk---snapshot-root) for the ownership checks enforced at startup.

Confirm that `GET /api/connector/version` returns `baseBuilds: true` and `snapshotImages: true`. Without both, the connector doesn't request base builds. Windows machines don't take builder leases.

While idle, a Linux pool machine polls Chopin for waiting base builds. After accepting a build, it stops polling for document work, clones the commit using a read-only repository credential, and runs the repository's blueprint commands inside the sandbox without adding install flags. Neither the checkout credential nor the upload credential enters the sandbox.

If setup fails or reaches the last 15 minutes of the builder lease, the connector uploads the clean pre-setup clone instead of partial setup changes. If upload doesn't finish before lease expiry, Chopin records no base.

## What's next

To see how Chopin records a base and what its builder reports, see [Build repository bases on pool builders](pool-image-bases.md).
