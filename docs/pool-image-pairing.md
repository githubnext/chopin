# Pair Azure pool machines for snapshot images

If you operate an Azure pool or implement a pool connector, use this guide to pair a VM and register its privileged helper's signing key. **Image snapshots support Linux pool machines only.** Windows pairs as before without a helper or an image key. Pairing doesn't configure snapshot storage or write a snapshot.

## Before you begin

Complete these prerequisites before enabling snapshot pairing:

- Configure [Azure managed-identity pairing](chopin-cli.md#server-configuration-and-pool-api).
- For Windows pools, set `CHOPIN_POOL_ATTESTATION_WINDOWS_RESOURCES` to a comma-separated list of Windows Flexible scale-set ARM IDs. Each set must be within `CHOPIN_POOL_ATTESTATION_RESOURCES`. Chopin checks the validated resource ID and the `<set>_<8 hex digits>` VM name, not the connector's OS label. Keep the list stable and don't include Linux sets. Limit permission to create named VMs in these resource groups to trusted operators and the scaler. With the flag on, standalone Windows VMs can't use managed-identity pairing; use an operator one-time key. An empty list allows no Windows managed-identity pairing.
- Set `CHOPIN_OPERATORS` so an operator can issue the scaler's bearer token.
- Deploy a scaler that can register Linux VM identities from Azure inventory.
- Give each Linux connector its expected Azure Resource Manager (ARM) resource ID during provisioning.
- Keep the server clocks synchronized so Azure documents arrive within the allowed time difference.
- Restrict Instance Metadata Service (IMDS) access to the privileged helper.
- Restrict who can invoke the helper.
- Install OpenSSL and the operating system's certificate authority (CA) certificates on the server. The runtime image already includes both. Azure document verification uses its own bundled trust, not the operating system's CA list.

## Enable pairing

1. Create a private Ed25519 key in PKCS#8 PEM format on the server:

   ```sh
   (umask 077 && openssl genpkey -algorithm ED25519 -out pool-signing.pem)
   ```

2. Give every server slot the key through one of these settings in its secret environment:

   - `POOL_SIGNING_KEY_FILE`: the path to a copy of the key that only the server's account can read. Use it when your environment file can't hold a value of several lines, such as one passed to `docker run --env-file`. Install the copy:

     ```sh
     sudo install -D -m 0600 -o SERVICE_USER pool-signing.pem /etc/chopin/pool-signing.pem
     ```

     Replace `SERVICE_USER` with the Linux user running Chopin (`1000` for the Docker image's `bun` user). Then set `POOL_SIGNING_KEY_FILE=/etc/chopin/pool-signing.pem`. In Docker, mount the copy read-only with `docker run --mount type=bind,source=/etc/chopin/pool-signing.pem,target=/run/secrets/pool-signing.pem,readonly` and set `POOL_SIGNING_KEY_FILE=/run/secrets/pool-signing.pem`. Unlike `-v`, this form refuses to start the container when the file is missing, instead of mounting an empty folder in its place.
   - `POOL_SIGNING_KEY`: the contents of `pool-signing.pem`. A Docker Compose `env_file` can hold it as a quoted value of several lines.

   Set only one of them: with both, or with a key the server can't read, the server refuses to start and names the setting to fix. Don't put the private key in the pool image.
3. Export the public key as 32 raw bytes in base64url without padding. Run this command on the host that holds `pool-signing.pem`:

   ```sh
   openssl pkey -in pool-signing.pem -pubout -outform DER \
     | tail -c 32 | openssl base64 -A | tr '+/' '-_' | tr -d '='
   ```

   The output is a 43-character public key. If you installed a copy of the key in step 2, delete the working copy with `rm pool-signing.pem`.

4. Put only that public key in the pool image.
5. After you deploy pool images whose helper registers a key, and that report their version as an `image:` label (see [Set up bases](pool-image-bases.md#set-up-bases)), set `SNAPSHOT_IMAGES=on`.
6. Confirm that each server slot returns `snapshotImages: true` and `snapshotImagesOs: ["linux"]` from `GET /api/connector/version`.

Before the connector tries to pair, follow [Scaler registration](#scaler-registration).

The setting defaults to off, including on upgrade. When it's off, Chopin doesn't advertise the feature, the new routes return `404`, and existing pairing works as before. Operator one-time keys still pair VMs, but those machines can't register a snapshot key.

The database migration runs even with pairing off. A server build that doesn't recognize `080_snapshot_pairing` can't start against an upgraded database.

## Scaler registration

When the server advertises Linux image snapshots, the scaler registers each Linux VM before it pairs. It doesn't register Windows VMs through this endpoint. Use the existing scaler bearer token. Read both values from the Azure inventory, not from the connector: send `{ "resourceId": armId, "vmId": uuid }` to `PUT /api/pool/attestations/mappings`. The server returns `204` for a new mapping or a repeat while the mapping is still unused. It returns `409` if the resource or UUID can't be registered again. Chopin consumes the mapping at pairing and never reuses a UUID it has consumed or removed.

For a VM of a Flexible scale set, also send `scaleSet`: the VM's `virtualMachineScaleSet.id` from Azure Resource Manager, for example `{ "resourceId": armId, "vmId": uuid, "scaleSet": "/subscriptions/SUB/resourceGroups/GROUP/providers/Microsoft.Compute/virtualMachineScaleSets/NAME" }`. Chopin keeps it, lower-cased, with the mapping, and counts a machine as a fork's copier only where this is the scale set `POOL_COPIER_SCALE_SET` names; a VM's name or a label its connector reports never makes it one. It's fixed by the first `PUT` for that VM: a repeat must send exactly what the first sent. A repeat that sends another `scaleSet`, adds one where the first sent none, or drops the one the first sent returns `409 attestation-in-use` and changes nothing, and so does any `PUT` for a VM that has paired or whose mapping was removed. Chopin logs each refusal with the VM's resource ID, its `vmId`, and why. A value that isn't a scale set's resource ID returns `400 invalid-request`. Omit it for a VM of no scale set. Send it only where `GET /api/connector/version` answers `"poolVmScaleSet": true`: an older Chopin refuses a mapping with `scaleSet` (`400 invalid-request`), so the VM would never pair.

Before deleting a Linux VM, send the same body to `DELETE /api/pool/attestations/mappings` and wait for `204`. If the VM has a paired machine that is still live, removal returns `409`; retire that machine through the pool API before removing the mapping. Removal keeps a permanent record of the UUID so a later scaler run can't register it again, even under a different resource ID. Chopin checks the scaler token again inside each mapping write: once a token's revocation is stored, no mapping or removal sent with it takes effect. When a new VM pairs at the resource ID of a revoked machine, that machine keeps the old resource ID in `superseded_resource_id`, so each resource ID stays on one machine row.

For legacy Windows VMs, send `{ "resourceId": armId, "os": "windows" }` to `POST /api/pool/attestations/fence` with the scaler bearer token before deleting the VM. Wait for `204`; a live machine returns `409`. A Windows name fence is permanent. Flexible scale sets use fresh resource paths for replacement VMs, so the scaler doesn't lift these fences. Chopin checks that the resource is in a configured Windows scale set before it accepts a name fence. It refuses name fences for Linux resources.

For Linux, UUID removal replaces name fencing. To supersede a name fence recorded before this protocol, send `createdAt` on the mapping `PUT`, from the VM's `properties.timeCreated` in Azure inventory. Use an ISO 8601 UTC timestamp, such as `2026-01-01T12:00:00Z`. The VM must have been created strictly after the fence, or after the machine's revocation if it paired without a UUID. Chopin refuses malformed timestamps and timestamps more than 30 seconds ahead of its clock. It also refuses a burned UUID, regardless of the timestamp. You can omit `createdAt` when the resource has no legacy fence.

## Pair a Linux pool VM on first boot

When the server advertises snapshot images for Linux, `chopin connect --attest` uses the pool image's privileged helper. The connector doesn't read the Azure Instance Metadata Service (IMDS) on this path. Windows keeps its existing Azure managed-identity pairing when the server advertises snapshot images only for Linux.

Before boot, configure the image's privileged helper with the identity and audience for pairing, and stage [the pool image](chopin-cli.md#2-stage-the-image-chopin-init) with its socket:

```sh
CHOPIN_URL=https://CHOPIN_HOST chopin init --agent atomic --image-helper SOCKET_PATH
```

At the VM's first boot, pair it with its resource ID from provisioning:

```sh
chopin connect --attest AUDIENCE --capability size:8 \
  --pool-resource-id RESOURCE_ID --install-service
```

Replace the following values:

- `CHOPIN_HOST`: Your Chopin server's host.
- `SOCKET_PATH`: The absolute path of the Unix socket from the pool image's helper configuration.
- `AUDIENCE`: The audience configured for Azure pairing, such as `https://management.azure.com/`.
- `RESOURCE_ID`: The full Azure resource ID for this VM from provisioning, not its name or UUID.

When Chopin advertises snapshot images for this machine's OS, first-boot `chopin connect` requires a trusted helper socket (`--image-helper`) owned by root that only root and the socket's group can open, at its real path, in folders only root can change; if the socket path is missing or untrusted, `chopin connect` stops without reading IMDS, pairing, or contacting the socket (and fails closed if Chopin's version endpoint cannot be checked). When Chopin reports snapshot images off for this OS and the socket is stopped or absent, a prepared pool image pairs without the helper and records that choice in `machine.json`; subsequent restarts of its service keep running without the helper or snapshot work (Chopin requires a registered helper key for snapshot leases and base builds). To move a pool from snapshot images off to on, replace existing helperless VMs (or clear their pairing and start the helper) so fresh VMs pair through the trusted helper. After a successful run, check `chopin status` for the connection and installed service.

Once a trusted socket path passes that check, the connector waits up to 57 seconds for each helper answer, or less when the challenge expires sooner. Keep each helper request within that, and give the helper's service a longer start limit, such as a `TimeoutStartSec` of 60 seconds, so that the connector reports a stuck helper itself. If the helper doesn't answer in time, or ends the connection without answering (for example, because systemd stopped its service), `chopin connect` exits with code 1. When it finds the socket unit that listens on the helper's path, it names the helper's log, such as `journalctl -u NAME.socket -u 'NAME@*.service'` for a socket that starts one service per connection. When it doesn't, it gives the `systemctl list-sockets` command that finds the unit.

The connector doesn't log or save the Azure token or document. It saves the machine token that Chopin returns, then registers the helper key before opening a connection. If it doesn't get confirmation of key registration, the next `connect` resumes registration with a fresh challenge. Keep the socket configured for that attempt. The command exits with code `3` when the helper reports an already-used pairing token, the server answers `409 attestation-in-use` after a lost pairing response or a gateway's error, or the server refuses key registration because the VM was leased or has a different key. Stop retrying that VM and let the scaler replace it. If the helper couldn't read Azure metadata, the command exits with code `1`; the boot process can try again. If the pairing proof expires before Chopin confirms it, the command also exits with code `1`. A boot retry that reaches the helper stops with code `3` when the helper reports the already-used token.

## Connector protocol

The connector uses this protocol only when the server advertises `snapshotImages: true` and lists its operating system in `snapshotImagesOs`. The connector sends its usual protocol headers on every call. Challenges use the [pool signed-object format](pool-signed-objects.md). Each challenge contains a 10-digit decimal `nonce` string; preserve any leading zeros. Each challenge expires within five minutes. Make the following requests in order:

| Step                       | Request                                                                                                   | Result                                                                                                                |
| -------------------------- | --------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| 1. Get a pairing challenge | `POST /api/connector/pair-challenges` with the provisioned `resourceId`                                   | `{ "challenge": envelope }`. The signed purpose is `pair`, and the signed `resourceId` names the VM's ARM resource.   |
| 2. Pair the VM             | `POST /api/connector/pairings` with `pool: true`, `attestation`, `challenge`, and `document`              | `{ "token": machineToken }`. The server saves the Azure `vmId` with the machine.                                      |
| 3. Get a key challenge     | `POST /api/connector/register-key-challenges` with the machine bearer token and `publicKey`               | `{ "challenge": envelope }`. The signed purpose is `register-key`; it includes `machineId` and the exact `publicKey`. |
| 4. Register the key        | `POST /api/connector/register-key` with the machine bearer token and `challenge`, `document`, and `proof` | `204`. The server saves the helper's full public key.                                                                 |

The helper checks the server's challenge before contacting IMDS. For pairing, put the managed identity JSON Web Token in `attestation`. Put the Azure `{ "encoding": "pkcs7", "signature": "…" }` response in `document` without changing it. For key registration, `publicKey` is the helper's raw Ed25519 public key as base64url, without padding. The helper checks that the challenge names its own key and returns the detached `proof` in [Helper key proof](pool-signed-objects.md#helper-key-proof).

Chopin checks the managed identity token against the configured Azure resources. It verifies the document signature and requires the signer to match a pinned Microsoft issuing certificate that chains to a pinned Microsoft TLS G2 root. The operating system's trust store can't add an issuer. The signer must be a valid TLS server certificate for `metadata.azure.com` or a regional name under it. Chopin doesn't fetch network resources or check revocation through a certificate revocation list (CRL) or the Online Certificate Status Protocol (OCSP).

If pairing returns `attestation-issuer-unpinned`, the connector says that Chopin doesn't pin the certificate that signed the VM's Azure document. Compare the issuer and authority-key fingerprint in the server log against [Azure Certificate Authority details](https://learn.microsoft.com/en-us/azure/security/fundamentals/azure-ca-details). Update the verified issuer bundle and its SHA-256 fingerprints as described in [Rotate Azure IMDS certificate pins](self-hosting.md#rotate-azure-imds-certificate-pins) before retrying.

A successful pair-challenge response means the requested resource has an unused scaler mapping. A refusal doesn't distinguish missing, fenced, and already-paired resources. Chopin doesn't write a reservation for a pair challenge. When pairing, Chopin matches the signed resource to the managed identity token and the Azure document's VM ID to the scaler's mapping. It records the nonce only if pairing succeeds.

If the mapping isn't ready, the server returns `503 attestation-not-registered` with `Retry-After: 60`. Before contacting the helper, the connector waits up to two minutes for a challenge when the mapping isn't ready or the server returns `429` or `503 attestation-busy`. The same refusal answers a resource ID the server's pool settings don't allow and a VM that already paired once, even one that never got its token. When the connector can't wait out the last `503 attestation-not-registered` within its two minutes, as when `Retry-After` asks for longer than is left, `chopin connect` exits with code 1. It says Chopin has no usable pairing registration for this VM and asks you to check the scaler's log and the server's pool settings. The scaler replaces a VM that paired before.

After obtaining the proof, the connector sends the same proof again on a network failure, a timeout, or HTTP `429`, `502`, `503`, or `504`. It honors `Retry-After` in seconds or as a standard GMT date, such as `Sun, 06 Dec 2026 12:00:00 GMT`. It stops if it can't read the value or if the requested wait outlasts the challenge. It doesn't follow redirects; set `CHOPIN_URL` to the server's final HTTPS origin. It doesn't ask the helper for a second proof. A `502`, a `504`, or any `503` except Chopin's refusals before pairing (`attestation-clock`, `attestation-busy`, `attestation-not-registered`) may follow a pairing Chopin made, so if the same proof then gets `409 attestation-in-use`, the connector exits with code 3 for the scaler to replace the VM, as after a lost response. If the Azure document's timestamps differ by more than two minutes, the server returns `503 attestation-clock` with `Retry-After: 5`. Check server clock synchronization if this persists. The two-minute tolerance doesn't extend the signed challenge's expiry.

Key registration checks that the document names the VM recorded at pairing and that the full key from the challenge verifies the helper's proof. PostgreSQL consumes the nonce and writes the result together, even when two server slots receive the same answer. A refused write doesn't let the requester change the key or VM named by an issued challenge. On `503 attestation-clock` or `503 attestation-busy`, the connector retries the same key registration request while its challenge is live.

Each server slot signs at most 1,000 pair challenges in a burst, then 20 per second. It spends signing budget only on an eligible resource. Each slot runs at most 2 public eligibility lookups at a time, so they never hold more than 2 of its 10 PostgreSQL connections. A lookup that hasn't answered within 2 seconds gets `503` with `Retry-After: 1`, and PostgreSQL ends its query within 2 seconds too. Excess requests get the same answer without reaching PostgreSQL. Chopin doesn't rate-limit by the reverse proxy's IP, which could group unrelated callers. Apply per-client fairness at the ingress instead. Authenticated key registration has its own budget: up to 2,000 in a burst per server slot, then 20 per second. Across slots, PostgreSQL allows at most 2,000 unexpired key reservations. Consumed reservations count toward this limit until their original expiry. Each machine can hold up to four unconsumed, unexpired reservations. If a limit is full, Chopin returns `429` with `Retry-After` for its oldest reservation. Consuming a challenge frees room for that machine, but not for the pool as a whole. Each slot runs at most 16 document verifications at a time. A saturated server returns `429` or `503` with `Retry-After`; wait that long before retrying.

Pair nonces start with 0–4. Key registration nonces start with 5–9. Chopin keeps accepted pair nonces and all issued key registration nonces for six hours and five minutes after the challenge expires. Expired entries don't count against the live cap. At full issuance, about 150,000 key entries can age through the live window and quarantine.

Register the key before the connector takes work. There is no re-enrollment after the first lease. If a leased machine tries either key registration request, Chopin revokes it and ends its work as it would for a lost VM. Before the first lease, a fresh proof for the same key can recover a lost `204` without changing the key. Use a new challenge for that retry; a consumed challenge never works again. Don't re-enroll when a connector with a registered key restarts after taking work.

## Prepare a pool image for repository base builds

To let a prepared Linux pool machine build repository bases, stage its image with one `image:` capability label and its snapshot settings. Use the VM image version as the label value, such as `image:2026.1205.1345`. Run the following command during the image build:

```sh
CHOPIN_URL=https://CHOPIN_HOST chopin init --agent atomic \
  --capability image:IMAGE_VERSION \
  --snapshot-root SNAPSHOT_DISK \
  --image-helper HELPER_SOCKET \
  --snapshot-image-size 64GiB
```

Replace `CHOPIN_HOST` with your Chopin server's host, `IMAGE_VERSION` with the image's version, and `SNAPSHOT_DISK` and `HELPER_SOCKET` as the following table describes. `chopin init` takes these options:

| Option                          | Value                                                                                                                                                                                                                                                                                                                             |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--snapshot-root SNAPSHOT_DISK` | The absolute path to the root-owned snapshot directory, with `images`, `exports`, and `staging` folders. The connector's user must be able to write to `staging`. Install the snapshot engine's launcher at `SNAPSHOT_DISK/engine/bin/atomic` and that release's packages in `SNAPSHOT_DISK/engine/node_modules`, all root-owned. |
| `--image-helper HELPER_SOCKET`  | The absolute path to the image helper's Unix socket.                                                                                                                                                                                                                                                                              |
| `--snapshot-image-size SIZE`    | The size of the base image, in bytes or GiB, such as `64GiB`: at least 1 GiB and a multiple of 4096 bytes.                                                                                                                                                                                                                        |

`chopin init` saves them with the image's other settings, and the VM's `chopin connect` and its service run on them. See [The snapshot disk](chopin-cli.md#the-snapshot-disk---snapshot-root) for the ownership rules the connector checks at start.

Confirm that `GET /api/connector/version` returns `baseBuilds: true` and `snapshotImages: true`. Without both set, the connector doesn't ask for a base build. Windows machines don't take builder leases.

While a Linux pool machine is idle, it asks Chopin whether a base is waiting. After the machine accepts a build, it stops asking for document work. It clones the commit in the job using a read-only credential for that repository. It then runs the repository's own blueprint commands in the image's sandbox, without adding install flags. The sandbox receives neither the checkout credential nor the upload credential.

If setup fails or runs into the last 15 minutes of the builder lease, the connector uploads the copy it took before setup. The published base then contains a plain clone, without partial setup changes. If the connector can't upload by the end of the lease, Chopin records no base.

## What's next

To see how Chopin records a base and what its builder reports, see [Build repository bases on pool builders](pool-image-bases.md).
