# Pair Azure pool machines for snapshot images

Use this guide if you operate an Azure pool or implement a pool connector. It tells how to pair a Linux VM, and how to register the signing key of its privileged helper. **Image snapshots support only Linux pool machines.** Windows pairs as before, without a helper or an image key. A pairing does not configure snapshot storage, and does not write a snapshot.

## Before you begin

Complete these prerequisites before you enable snapshot pairing:

- Configure [Azure managed-identity pairing](chopin-cli.md#server-configuration-and-pool-api).
- For Windows pools, set `CHOPIN_POOL_ATTESTATION_WINDOWS_RESOURCES` to a list of the ARM IDs of Windows Flexible scale sets, separated by commas. These IDs must be in `CHOPIN_POOL_ATTESTATION_RESOURCES`. These rules apply:
  - Chopin checks the validated resource ID and the `SCALE_SET_HEX8` VM name: the scale-set name, an underscore, and 8 lowercase hex digits. It does not check the OS label of the connector.
  - Keep the list stable, and do not include Linux sets. Let only trusted operators and the scaler create VMs in those resource groups.
  - With this setting, standalone Windows VMs cannot use managed-identity pairing. Use a one-time key from an operator for them. An empty list allows no Windows managed-identity pairing.
- Set `CHOPIN_OPERATORS`, so that an operator can issue the bearer token of the scaler.
- Deploy a scaler that registers the identities of Linux VMs from the Azure inventory.
- During provisioning, give each Linux connector its expected Azure Resource Manager (ARM) resource ID.
- Synchronize the server clocks, so that Azure documents arrive within the allowed time difference.
- Restrict Instance Metadata Service (IMDS) access, so that only the privileged helper can get to IMDS directly.
- Let only authorized callers call the helper.
- Install OpenSSL and the certificate authority (CA) certificates of the operating system on the server. The runtime image includes them. The verification of Azure documents uses its own bundled trust, not the CA list of the operating system.

## Enable pairing

To make the pool signing key and enable snapshot pairing, do these steps:

1. On the server, create a private Ed25519 key in PKCS#8 PEM format:

   ```sh
   (umask 077 && openssl genpkey -algorithm ED25519 -out pool-signing.pem)
   ```

2. Give each server slot the key through one of these settings in its secret environment. Do not put the private key in the pool image.

   - **`POOL_SIGNING_KEY_FILE`:** The path to a copy of the key that only the server account can read. Use this setting when your environment file cannot hold multiline values, for example with `docker run --env-file`. Install the copy:

     ```sh
     sudo install -D -m 0600 -o SERVICE_USER \
       pool-signing.pem /etc/chopin/pool-signing.pem
     ```

     Replace `SERVICE_USER` with the Linux user that runs Chopin (`1000` for the `bun` user of the Docker image). Then set `POOL_SIGNING_KEY_FILE=/etc/chopin/pool-signing.pem`.

     In Docker, mount the file read-only, so that the container does not start if the file is missing. (`-v` creates an empty directory instead.)

     ```sh
     docker run \
       --mount type=bind,source=/etc/chopin/pool-signing.pem,target=/run/secrets/pool-signing.pem,readonly \
       -e POOL_SIGNING_KEY_FILE=/run/secrets/pool-signing.pem ...
     ```

   - **`POOL_SIGNING_KEY`:** The inline contents of `pool-signing.pem`, for example as a quoted multiline value in a Docker Compose `env_file`.

   Set only one of these variables. If both are set, or the server cannot read the key, startup fails and names the setting to correct.

3. On the host that holds `pool-signing.pem`, export the public key as 32 raw bytes in unpadded base64url:

   ```sh
   openssl pkey -in pool-signing.pem -pubout -outform DER \
     | tail -c 32 | openssl base64 -A | tr '+/' '-_' | tr -d '='
   ```

   The output is a public key of 43 characters. If you installed a copy in step 2, delete the working copy with `rm pool-signing.pem`.

4. Put only that public key in the pool image.

5. Deploy pool images whose connector registers the helper key, and reports the configured pool image label (`image:`). See [Prepare bases](pool-image-bases.md#set-up-bases).

6. Set `SNAPSHOT_IMAGES=on` on each server slot, and restart each slot.

7. Make sure that each server slot returns `snapshotImages: true` and `snapshotImagesOs: ["linux"]` from `GET /api/connector/version`.

Before a connector tries to pair, configure [Scaler registration](#scaler-registration).

With Azure managed-identity pairing (`CHOPIN_POOL_ATTESTATION_*`), set `SNAPSHOT_IMAGES` to `on` or `off`. If it is not set, the server does not start (see [Azure pools and `SNAPSHOT_IMAGES`](self-hosting.md#azure-pool-saving)). Without Azure pairing, `SNAPSHOT_IMAGES` is `off` by default. While it is off, these rules apply:

- Chopin does not advertise the feature.
- The snapshot pairing routes return `404`.
- Existing pairing works as before. One-time keys from operators still pair VMs, but those machines cannot register a snapshot key.

The database migration (`080_snapshot_pairing`) runs even with pairing off. A server build that does not know this migration cannot start against an upgraded database.

## Scaler registration

When the server advertises Linux image snapshots, the scaler registers each Linux VM before it pairs. It uses the existing bearer token of the scaler. Do not register Windows VMs through this endpoint.

### Register a Linux VM

Read both values from the Azure inventory, not from the connector. Send `{ "resourceId": ARM_ID, "vmId": VM_UUID }` to `PUT /api/pool/attestations/mappings`. These answers are possible:

- `204` for a new mapping, or for an identical repeat while the mapping is not used yet.
- `409` if the resource or the UUID cannot be registered again. Chopin consumes the mapping at the pairing, and never uses a consumed or removed UUID again.

For a VM in a Flexible scale set, also include `scaleSet`, set to the `virtualMachineScaleSet.id` of the VM from Azure Resource Manager:

```json
{
	"resourceId": "ARM_ID",
	"vmId": "VM_UUID",
	"scaleSet": "/subscriptions/SUB/resourceGroups/GROUP/providers/Microsoft.Compute/virtualMachineScaleSets/NAME"
}
```

Replace `ARM_ID`, `VM_UUID`, `SUB`, `GROUP`, and `NAME` with the values of the VM from the Azure inventory. These rules apply to `scaleSet`:

- Send `scaleSet` only when `GET /api/connector/version` returns `"poolVmScaleSet": true`. Older Chopin versions refuse it with `400 invalid-request`, which blocks the pairing. Omit it for VMs outside a scale set.
- Chopin stores `scaleSet` in lowercase. It treats a machine as a fork copier only when its stored value matches `POOL_COPIER_SCALE_SET`. The name of a VM, or the labels of its connector, never make it a copier.
- The first `PUT` locks `scaleSet` for that VM. These requests return `409 attestation-in-use`, change nothing, and log the resource ID, the `vmId`, and the reason:
  - A repeat that changes, adds, or drops `scaleSet`.
  - A `PUT` for a VM that is already paired or removed.

  A value that is not a scale set returns `400 invalid-request`.

### Remove a mapping or fence a legacy VM

- **Remove a Linux VM mapping:** Before you delete a Linux VM, send `{ "resourceId": ARM_ID, "vmId": VM_UUID }` to `DELETE /api/pool/attestations/mappings`, and wait for `204`. If the VM still has a live paired machine, the removal returns `409`. Then retire that machine through the pool API first. The removal records the UUID permanently, so that later scaler runs cannot use it again under any resource ID.
- **Revoked scaler tokens:** Chopin checks the scaler token again in each mapping write. After Chopin stores the revocation of a token, no mapping or removal sent with that token has an effect.
- **Reused resource IDs:** A new VM can pair at the resource ID of a revoked machine. Then the revoked row keeps its old path in `superseded_resource_id`, so that each resource ID belongs to one active row.
- **Fence a legacy Windows VM:** Before you delete a legacy Windows VM, send `{ "resourceId": ARM_ID, "os": "windows" }` to `POST /api/pool/attestations/fence` with the scaler token. Wait for `204` (`409` if the VM is live). Chopin accepts fences only for configured Windows scale sets, and refuses Linux resources. Fences are permanent, because Flexible scale sets give new resource paths to replacement VMs.
- **Replace a legacy Linux name fence:** On Linux, UUID removal replaces name fencing. To replace an older name fence, include `createdAt` on the mapping `PUT`. Take it from the `properties.timeCreated` of the VM, in ISO 8601 UTC (for example `2026-01-01T12:00:00Z`). These rules apply:
  - The timestamp must be strictly after the fence, or after the revocation of a machine without a UUID.
  - The timestamp must be no more than 30 seconds ahead of the clock of Chopin.
  - Chopin still refuses burned UUIDs, whatever `createdAt` is.
  - Omit `createdAt` when no legacy fence exists.

## Pair a Linux pool VM on first boot

When the server advertises snapshot images for Linux, `chopin connect --attest` pairs through the privileged helper of the pool image. It does not read Azure IMDS directly. When only Linux snapshot images are advertised, Windows keeps its existing managed-identity pairing.

1. Before boot, configure the privileged helper with the pairing identity and the audience. Then stage [the pool image](chopin-cli.md#2-stage-the-image-chopin-init) with its socket:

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

   - `CHOPIN_HOST`: The host of your Chopin server.
   - `SOCKET_PATH`: The absolute path of the Unix socket of the helper.
   - `AUDIENCE`: The Azure pairing audience, for example `https://management.azure.com/`.
   - `RESOURCE_ID`: The full Azure resource ID of the VM from provisioning, not its name or UUID.

3. To make sure that the connection and the installed service are active, run `chopin status`.

### Helper trust, timeouts, and exit codes

The connector enforces these checks when it pairs:

- **Trusted helper socket:** When Chopin advertises snapshot images for this OS, `--image-helper` must point to a real path. Root owns it, only root and the group of the socket can get to it, and it is in folders that only root can change. `chopin connect` fails closed, and does not read IMDS, pair, or touch the socket, in these cases:
  - The socket is missing or not trusted.
  - The connector cannot check the version endpoint of Chopin.
- **Snapshot images off:** The socket can be stopped or absent. Then a prepared pool image pairs without the helper only when two conditions are true: Chopin confirms that snapshot images are off for this OS, and the connector has no key registration pending. It records that choice in `machine.json`. These rules apply:
  - A pending key registration stops at the failed socket check, even if the server now reports snapshot images off.
  - Service restarts continue to run without the helper, and without snapshot work, because snapshot leases and base builds need a registered helper key.
  - To enable snapshot images on an existing pool, replace the VMs without a helper. New VMs then pair through the helper.
- **Helper timeout:** After the socket check passes, the connector waits up to 57 seconds for each response of the helper, or less if the challenge expires sooner. Give the helper service a longer start timeout, for example `TimeoutStartSec=60s`, so that the connector itself reports a helper that does not answer. On a timeout or an unexpected close, `chopin connect` exits with code `1`. It prints the log command of the socket unit (for example `journalctl -u NAME.socket -u 'NAME@*.service'`), or `systemctl list-sockets` to find it.
- **Credential handling and key resumption:** The connector never logs or saves the Azure token or document. It saves the returned machine token, and registers the helper key before it opens a connection. If the key confirmation is lost, the next `connect` continues the registration with a new challenge, while the socket stays configured.

The following table lists the failure exit codes of `chopin connect` during snapshot pairing:

| Exit code | When it occurs                                                                                                                                                                                                                                                                                                                               | Next action                                                                                                                                       |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `1`       | The helper could not read Azure metadata, timed out, or closed early. Or, the pairing proof expired before the confirmation.                                                                                                                                                                                                                 | Try again at boot. If the pairing challenge expired after its submission, the error tells that the scaler replaces the VM. Then do not try again. |
| `3`       | The helper reports a pairing token that was already used. Or, the server returns `409 attestation-in-use` after a lost response or a gateway error. Or, the key registration is refused (`409 key-registration-refused`), or the machine is revoked (`401 machine-revoked`). Other refusals and transport errors do not cause exit code `3`. | Stop the retries, and let the scaler replace the VM.                                                                                              |

A boot retry after an exit `1` can get to the helper, and the helper can report a token that was already used. Then the command stops with code `3`.

## Connector protocol

The connector uses this protocol only when `GET /api/connector/version` returns `snapshotImages: true`, and includes the OS of the connector in `snapshotImagesOs`. Send the standard protocol headers of the connector on each call. These rules apply to challenges:

- They use the [pool signed-object format](pool-signed-objects.md).
- They include a `nonce` string of 10 decimal digits. Keep the leading zeros.
- They expire within five minutes.

The following table lists the protocol requests in sequence:

| Step                       | Request                                                                                                    | Result                                                                                                                |
| -------------------------- | ---------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| 1. Get a pairing challenge | `POST /api/connector/pair-challenges` with the provisioned `resourceId`                                    | `{ "challenge": envelope }`. The signed purpose is `pair`, and `resourceId` names the ARM resource of the VM.         |
| 2. Pair the VM             | `POST /api/connector/pairings` with `pool: true`, `attestation`, `challenge`, and `document`               | `{ "token": machineToken }`. The server saves the Azure `vmId` with the machine.                                      |
| 3. Get a key challenge     | `POST /api/connector/register-key-challenges` with the machine bearer token and `publicKey`                | `{ "challenge": envelope }`. The signed purpose is `register-key`. It includes `machineId` and the exact `publicKey`. |
| 4. Register the key        | `POST /api/connector/register-key` with the machine bearer token, and `challenge`, `document`, and `proof` | `204`. The server saves the full public key of the helper.                                                            |

### Proof validation and certificate pins

- **Helper inputs:** The helper validates the challenge of the server before it contacts IMDS. These rules apply:
  - Put the managed-identity JSON Web Token in `attestation`, and the raw Azure `{ "encoding": "pkcs7", "signature": "…" }` response in `document`.
  - For the key registration, `publicKey` is the raw Ed25519 public key of the helper, in unpadded base64url.
  - The helper verifies that the challenge names its own key. It returns the detached `proof` that [Helper key proof](pool-signed-objects.md#helper-key-proof) describes.
- **Certificate pinning:** Chopin verifies the managed-identity token against the configured Azure resources. It checks that the signer of the document matches a pinned Microsoft issuing certificate, which chains to a pinned Microsoft TLS G2 root. These rules apply:
  - The OS trust store cannot add an issuer.
  - The signer must be a valid TLS server certificate for `metadata.azure.com`, or for a regional name under it.
  - Chopin does no network fetches, no certificate revocation list (CRL) checks, and no Online Certificate Status Protocol (OCSP) checks.
- **Errors for issuers that are not pinned:** If pairing returns `attestation-issuer-unpinned`, compare the issuer and the authority-key fingerprint in the server log with [Azure Certificate Authority details](https://learn.microsoft.com/en-us/azure/security/fundamentals/azure-ca-details). Before you try again, update the verified issuer bundle and its SHA-256 fingerprints, as [Rotate Azure IMDS certificate pins](self-hosting.md#rotate-azure-imds-certificate-pins) tells.

### Retries, clock skew, and refusal handling

- **Challenge eligibility:** A pair-challenge response that succeeds confirms an unused scaler mapping. It does not write a reservation. Refusals do not tell a missing resource from a fenced or already-paired resource. At the pairing, Chopin does these checks:
  - It matches the signed resource to the managed-identity token.
  - It matches the VM ID of the document to the scaler mapping.
  - It records the nonce only on success.
- **Wait for a challenge:** The mapping can be not ready (`503 attestation-not-registered` with `Retry-After: 60`), or the server can return `429` or `503 attestation-busy`. Then the connector waits up to two minutes before it calls the helper. These rules apply:
  - The same `attestation-not-registered` refusal answers resource IDs that are not allowed, and VMs that already paired (even one that never got its token).
  - If the wait expires before a challenge comes, `chopin connect` exits with code `1`. It asks you to examine the scaler log and the pool settings of the server. The scaler replaces VMs that paired before.
- **Retry of a proof:** After the connector gets a proof, it sends the same proof again on network failures, timeouts, or HTTP `429`, `502`, `503`, or `504`. These rules apply:
  - It obeys `Retry-After`, in seconds or as a GMT date, for example `Sun, 06 Dec 2026 12:00:00 GMT`.
  - It stops if it cannot read `Retry-After`, or if `Retry-After` lasts longer than the challenge.
  - It never follows redirects. Set `CHOPIN_URL` to the final HTTPS origin.
  - It never asks the helper for a second proof.
- **Ambiguous gateway errors:** A `502`, a `504`, or a `503` that is not a refusal before pairing can follow a completed pairing. The `503` refusals before pairing are `attestation-clock`, `attestation-busy`, and `attestation-not-registered`. A later `409 attestation-in-use` then causes exit code `3`, so that the scaler replaces the VM.
- **Clock skew:** If the timestamps of the Azure document are more than two minutes different from the server clock, Chopin returns `503 attestation-clock` with `Retry-After: 5`. If this continues, examine the clock synchronization of the server. The tolerance of two minutes does not make the signed challenge last longer.
- **Atomic key registration:** The key registration verifies that the document names the paired VM, and that the full key of the challenge verifies the proof. These rules apply:
  - PostgreSQL consumes the nonce and writes the key in one step, across slots.
  - Refused writes never change the key or the VM of an issued challenge.
  - On `503 attestation-clock` or `503 attestation-busy`, the connector sends the same request again while its challenge is live.
- **No new enrollment after a lease:** Register the key before you accept work. These rules apply:
  - If a leased machine calls either key-registration endpoint, Chopin revokes it, and ends its work as for a lost VM.
  - Before the first lease, a new challenge and proof for the same key can recover a lost `204` without a change of the key. A consumed challenge never works again.
  - Do not enroll again when a connector with a registered key restarts after it accepted work.

### Rate limits and nonce retention

The following table lists the limits for each slot and for the pool during snapshot pairing:

| Resource                               | Limit                                                                                                                                                                  | Behavior above the limit                                                                                                                                             |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pair-challenge signing (each slot)     | 1,000 burst, then 20 each second (used only on eligible resources)                                                                                                     | `429` with `Retry-After`                                                                                                                                             |
| Public eligibility lookups (each slot) | Two lookups at the same time (this caps the use at 2 of 10 PostgreSQL connections). The response has a deadline of 2 seconds, but a lookup in progress keeps its slot. | `503` with `Retry-After: 1` (requests above the limit do not use PostgreSQL)                                                                                         |
| Key-challenge signing (each slot)      | 2,000 burst, then 20 each second                                                                                                                                       | `429` with `Retry-After`                                                                                                                                             |
| Unexpired key reservations (pool)      | 2,000 across slots (consumed entries count until their original expiry), and four for each machine                                                                     | `429` with `Retry-After`. It waits for the first expiry under the limit that is full (pool or machine). If both limits are full, it waits for the longer of the two. |
| Document verifications (each slot)     | 16 at the same time                                                                                                                                                    | `503` with `Retry-After: 1`                                                                                                                                          |

Chopin does not limit the rate by the IP address of the reverse proxy, because that can put unrelated callers in one group. Apply fairness for each client at your ingress. When Chopin consumes a key challenge, a slot becomes free for that machine, but not for the cap of the pool.

Pair nonces start with `0`–`4`. Key-registration nonces start with `5`–`9`. Chopin keeps accepted pair nonces, and all issued key-registration nonces, for six hours and five minutes after the challenge expires. Expired entries do not count against the live cap. At full issuance, about 150,000 key entries can move through the live window and quarantine.

## Prepare a pool image for repository base builds

To let a Linux pool machine build repository bases, stage its image with its snapshot settings and one `image:` capability label. The label uses the version of the VM image, for example `image:2026.1205.1345`:

```sh
CHOPIN_URL=https://CHOPIN_HOST chopin init --agent atomic \
  --capability image:IMAGE_VERSION \
  --snapshot-root SNAPSHOT_DISK \
  --image-helper HELPER_SOCKET \
  --snapshot-image-size 64GiB
```

Replace `CHOPIN_HOST` with the host of your Chopin server, and `IMAGE_VERSION` with the version of the image. Replace `SNAPSHOT_DISK` and `HELPER_SOCKET` as the following table tells:

| Option                          | Value                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--snapshot-root SNAPSHOT_DISK` | The absolute path to the snapshot directory that root owns, with `images`, `exports`, and `staging` folders. The user of the connector must be able to write to `staging`. Install the launcher of the snapshot engine at `SNAPSHOT_DISK/engine/bin/atomic`, and the packages of that release in `SNAPSHOT_DISK/engine/node_modules`, all owned by root. |
| `--image-helper HELPER_SOCKET`  | The absolute path to the Unix socket of the image helper.                                                                                                                                                                                                                                                                                                |
| `--snapshot-image-size SIZE`    | The size of the base image, in bytes or GiB, for example `64GiB`. It is at least 1 GiB, and a multiple of 4096 bytes.                                                                                                                                                                                                                                    |

`chopin init` saves these settings with the other options of the image, so that `chopin connect` and its service use them again. For the ownership checks at startup, see [The snapshot disk](chopin-cli.md#the-snapshot-disk---snapshot-root).

Make sure that `GET /api/connector/version` returns `baseBuilds: true` and `snapshotImages: true`. Without both, the connector does not request base builds. Windows machines do not accept builder leases.

While a Linux pool machine is idle, it polls Chopin for base builds that wait. After it accepts a build, it does these steps:

1. It stops the polls for document work.
2. It clones the commit with a read-only repository credential.
3. It runs the blueprint commands of the repository in the sandbox, without added install flags.

Neither the checkout credential nor the upload credential goes into the sandbox.

If the setup fails, or gets to the last 15 minutes of the builder lease, the connector uploads the clean clone from before the setup. It does not upload partial setup changes. If the upload does not finish before the lease expires, Chopin records no base.

<a id="whats-next"></a>

## Next steps

To see how Chopin records a base and what its builder reports, see [Build repository bases on pool builders](pool-image-bases.md).
