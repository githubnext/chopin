# Build repository bases on pool builders

Use this guide if you operate an Azure pool with snapshot images. It tells how to prepare repository bases, and how to make sure that Chopin builds them. A base is a repository clone whose setup already ran. Planners on pool machines use it as their starting filesystem.

This guide covers the configuration of base builds, and the events that start a build (including pushes that change the setup). It also covers the lifecycle of builders, setup failures, and the storage of bases. If you implement a pool connector, see [Connector reference](#connector-reference) for the builder requests and the validation rules. This guide does not cover how a connector runs the repository setup, or how a Planner restores files from a base.

## Before you begin

Make sure of these prerequisites before you configure base builds:

- `SNAPSHOT_IMAGES=on`, with pairing configured as [Pair Azure pool machines for snapshot images](pool-image-pairing.md) tells.
- `SNAPSHOT_STORE_URL` points to your snapshot store. See [Planner snapshot store](self-hosting.md#planner-snapshot-store-snapshot_store_url).
- The GitHub App for Chopin is installed on the target repository. Then Chopin can read the commit, and make a read-only clone credential.
- You have a pool status token (`chopin_ps_…`) to query `GET /api/pool/machines` and `GET /api/pool/demand`. See [Server configuration and pool API](chopin-cli.md#server-configuration-and-pool-api).
- `curl` and `jq` are installed where you run the verification commands. `CHOPIN_URL` is set to the origin of your Chopin server (for example `https://chopin.example`).

<a id="set-up-bases"></a>

## Prepare bases

Chopin builds and uses bases again for each OS and pool image, so each pool VM must advertise its image version. To label your pool image and verify base builds, do these steps:

1. In the build of your pool image, add `--capability image:IMAGE_VERSION` to `chopin init`:

   ```sh
   CHOPIN_URL=https://CHOPIN_HOST chopin init --agent atomic \
     --capability image:IMAGE_VERSION
   ```

   Replace `CHOPIN_HOST` with the host of your Chopin server. Replace `IMAGE_VERSION` with a unique version for each image build, for example `2026.1205.1345`. Keep your other `chopin init` options. Each VM created from the image reports `image:IMAGE_VERSION` at boot, together with its size label.

2. Deploy the image to your pool.

3. Make sure that each pool VM reports exactly one `image:` label:

   ```sh
   curl -sS -H "Authorization: Bearer STATUS_TOKEN" \
     "$CHOPIN_URL/api/pool/machines" | jq '.[] | {label, capabilities}'
   ```

   Replace `STATUS_TOKEN` with your pool status token. The `capabilities` list of each VM must include `"image:IMAGE_VERSION"` one time.

   VMs that report no `image:` label, or more than one, never build bases. Their Planners start from plain clones. Chopin logs each VM that is not configured correctly one time, with the correction:

   ```text
   chopin: pool machine MACHINE_NAME (MACHINE_ID) reports no `image:` label, so it builds no repository base and its Planners start from a plain clone. Add `--capability image:VERSION` to the `chopin init` that builds its pool image, where VERSION is the image's version.
   ```

   `MACHINE_NAME` and `MACHINE_ID` match the name and the ID of the VM from `GET /api/pool/machines`.

4. Open a document on a repository, and send a message to its Planner. The first Planner for a repository on a new image puts a base build in the queue.

5. To make sure that Chopin built the base, poll until a builder shows `"closeWhy": "built"`:

   ```sh
   curl -sS -H "Authorization: Bearer STATUS_TOKEN" \
     "$CHOPIN_URL/api/pool/demand" | jq '.machines[] | select(.builder)'
   ```

   During the build, the machine shows `"leased": true` and `"builder": true`. After Chopin records the base, the same machine shows `"closeWhy": "built"`. Later Planners for that repository and image start from the base.

To start new builds automatically when a push changes the repository setup, subscribe the GitHub App webhook to **Push**. See [Build bases again after a push](authentication.md#build-bases-again-after-a-push).

If no machine becomes a builder, examine the eligibility rules in [Builders](#builders). If the builder closes with a different `closeWhy`, see [Builders in the pool's demand](#builders-in-the-pools-demand).

## When Chopin builds a base

Chopin keeps one current base for each repository, OS, and pool image. It puts a build in the queue in three cases:

- **Planner request:** A Planner on a pool machine asks for the base of its repository. No base exists for that repository, OS, and image, or the current base is at least 24 hours old.
- **Push that changes the setup:** A push to the default branch adds, changes, or removes `.atomic/blueprint.yaml` (in any folder) or a known lockfile. These rules apply:
  - Chopin builds again each base of that repository that a Planner requested in the last 7 days, whatever its age.
  - This needs the **Push** webhook of the GitHub App (see [Build bases again after a push](authentication.md#build-bases-again-after-a-push)).
  - Forced pushes, branch creations, and deliveries with 2,048 or more commits also start new builds, because GitHub can omit the changed files.
- **Hourly refresh:** Every hour, Chopin looks at the bases that Planners requested in the last 7 days. It puts a new build in the queue for each one whose current base is at least 24 hours old. The current base continues to serve while its replacement waits. Inactive repositories stop new builds after 7 days. Chopin measures the window of 7 days with the database clock, across all server slots.

Chopin knows these lockfiles, in any directory: `bun.lock`, `bun.lockb`, `Cargo.lock`, `composer.lock`, `flake.lock`, `Gemfile.lock`, `go.sum`, `npm-shrinkwrap.json`, `package-lock.json`, `packages.lock.json`, `Pipfile.lock`, `pnpm-lock.yaml`, `poetry.lock`, `uv.lock`, and `yarn.lock`.

### Build scheduling, pacing, and retries

These rules apply to builds at the same time, to the merge of pushes, and to waits after failures:

- **One build at a time:** The current base continues to serve while a replacement builds from the head of the default branch at the lease time. These rules apply:
  - A push while a build waits makes no extra work.
  - A push while a build runs or reads the head puts one follow-up build in the queue.
- **Push pacing and duplicates:** A build that a push starts begins no sooner than 15 minutes after the start of the previous build of that repository, OS, and image. Chopin measures this time on the database clock, and merges the pushes between. These rules apply:
  - Chopin records each push one time, by its before and after commits and the GitHub push timestamp, across all server slots.
  - It forgets pushes after 7 days.
  - It treats a push back to an earlier commit, or a later push with the same change, as new.
- **Writer failover:** Only the process that holds the writer lease processes pushes. Wanted builds stay durable in PostgreSQL until a build after the push finishes. If a builder machine is lost, Chopin puts its build back in the queue, and push pacing still applies to that retry. A new writer that gets the lease also obeys the durable pacing, and the failure wait that applies.
- **Waits after failures:** These rules apply:
  - After a build ends with no recorded base, Chopin waits one hour before it tries again. It measures the hour from the end of the build, on the database clock. A push that changes the setup ends this wait.
  - A repository that Chopin cannot read also waits one hour, in the memory of the active writer. A new writer that gets the lease can try again sooner.
  - If two different VMs report a base as too large, Chopin does not try again for that commit and image. See [When a base is too large to check](#when-a-base-is-too-large-to-check).

## Builders

A builder is a spare pool machine leased for one base build. Chopin leases a spare as a builder only when all these conditions are true:

- It has a registered helper key.
- It is connected and accepts launches.
- It is not in a drain.
- It matches the configured pool size of its OS.
- It advertises the target `image:` label.

Builders are different from document runners in three ways:

- **Strict isolation:** A builder runs one base build and nothing else. No document launch or user credential gets to it. It gets only credentials for its own base prefix in the snapshot store, and for a clone of the one target repository.
- **Single-use lifecycle:** A builder is spent as soon as its build finishes, or if the machine disconnects or is revoked. It never goes back to the spare pool, and a document runner never becomes a builder.
- **Lease limit of one hour:** Builder leases expire after one hour. After the expiry, Chopin records no base, marks the builder spent, and counts the build as one that left no base.

The pool scaler replaces spent builders in the same way as any spent VM.

## Builders in the pool's demand

`GET /api/pool/demand` reports an active builder with `"leased": true` and `"builder": true`. After the build ends, `closeWhy` reports one of these values:

- `built`: The build ended, and Chopin recorded its base.
- `start-deadline`: The connector reported a build that made no base.
- `max-life`: The lease of one hour expired before the build finished.
- `gone`: The builder machine disconnected or was revoked.

A base build that waits shows in `unplaceable` while at least one pool machine with its image exists. Its `needs` list its OS label, the default labels of the pool, and the configured size of the pool for that OS. If an eligible spare is free, it claims the build. The scaler then does not start another VM.

<a id="when-a-repositorys-setup-fails"></a>

## When the setup of a repository fails

A builder clones the repository, and then runs its blueprint setup. These rules apply:

- If the setup fails, times out, or cannot be used, Chopin records the clean clone from before the setup (`"kind": "clone-only"`). A setup cannot be used if `.atomic/blueprint.yaml` is not valid, for example a step with no `run`. It also cannot be used if a step uses an action the pool machine cannot run, or if it fails another way.
- A completed setup records `"kind": "blueprint"`.
- The current base is the newest `"blueprint"` base. If no `"blueprint"` base exists, it is the newest `"clone-only"` base.

When a plain clone becomes the current base, Chopin posts one notice in Chat for each document whose Planner waited for the build:

> Chopin couldn't prepare this repository: step 2 of its setup failed (exit 1). New sessions start from a plain clone of the repository until its setup is fixed.

When the setup times out, Chopin posts this notice instead:

> Chopin couldn't prepare this repository: its setup didn't finish in time. New sessions start from a plain clone of the repository until its setup is fixed.

When `.atomic/blueprint.yaml` is not valid, Chopin posts this notice:

> Chopin couldn't prepare this repository: its setup file, .atomic/blueprint.yaml, isn't valid. New sessions start from a plain clone of the repository until its setup is fixed.

For a step whose action the pool machine cannot run, the notice says "its setup uses an action Chopin can't run". For a setup that fails in a different way, it says "its setup couldn't run".

The log of the builder machine keeps the error of a build that made no base. Chopin receives only those reasons.

Correct the setup in the repository. Chopin puts a new build in the queue in these cases:

- A push to the default branch changes `.atomic/blueprint.yaml` or a lockfile, with the webhook configured.
- The plain clone is 24 hours old, and a Planner or the hourly refresh requests it.

New builds from pushes still obey the activity window of 7 days and the pacing of 15 minutes that [When Chopin builds a base](#when-chopin-builds-a-base) describes.

Chopin trusts the exit status of the setup command. A setup script can exit with `0` without a complete setup. It then makes a `"blueprint"` base for that repository, until the next build that succeeds replaces it.

## When a base is too large to check

The pool image helper of a builder checks each base that it saves. If the base is larger than the size limit of the helper, the builder reports the failure to Chopin. It logs the message of the helper locally, with the size of the base and the limit:

```text
The pool image helper found this repository's base too large to check: HELPER_MESSAGE
```

`HELPER_MESSAGE` is the text that the helper returns on the pool VM. The words of the helper stay on the pool machine. Chopin gets only the `"too-large"` reason code.

To prevent one bad machine from a block of a repository, Chopin needs two confirmations:

- **First report:** Chopin tries again on a different builder after one hour, as for each build that left no base.
- **Second different pool VM:** Builders on two different pool VMs can report the same commit and image as too large. Each VM counts one time, whatever its pairings. Then Chopin stops the builds of that commit on that image. Reports stay with the builder leases across server restarts and slots.
- **Chat notice:** When the refusal becomes final, Chopin posts one line in Chat for each document that waits. It posts this line one time at most for each document, commit, and image, across asks and restarts:

> Chopin couldn't build this repository's base at commit ccccccc: the machine image's helper found it too large to check. New sessions start from a plain clone of the repository until its default branch moves to another commit or the machine image changes. The log of the machine that built it has the size and the limit.

These rules apply after the final refusal:

- Planners that ask within the next hour start no build.
- Later asks check the head of the default branch. If it is still the refused commit, Chopin leases no builder. Each document that waits and did not get the notice gets it.
- Pushes back to that commit also do not start builds.

Chopin builds the base again after the default branch moves to a new commit, or after the pool runs a different image version. To correct the limit, make the repository checkout and the setup smaller, or increase the limit of the helper in a new pool image.

## Storage that bases take

Recorded bases do not change. Each new build adds one base, which takes approximately `compactBytes` from the base descriptor. Chopin schedules these builds at most one time each day for each active repository, OS, and pool image. Builds that pushes start, which change the setup, add to these, at least 15 minutes apart.

The hourly cleanup of the snapshot store removes `REPOSITORY/_bases/BASE_ID/` when no Planner needs it. The cleanup keeps each base that matches one of these conditions:

- It is the current base for an OS and pool image: the newest `"blueprint"` base, or else the newest `"clone-only"` base.
- It is the starting base of the Planner chain of a document, even after a newer base replaces it.
- A recorded save on a current chain refers to it.

The cleanup also deletes the folders of failed builds after their builders end. It skips a repository while any of its builds is in progress. For the cleanup rules, see [Self-hosting](self-hosting.md#how-the-snapshot-store-works).

Do not delete bases from the store manually. The saved files of a Planner can still depend on an older base.

## Trust boundary

The labels of a builder (`os:`, `size:`, and `image:`) come from its connector, as on each pool machine. A compromised connector could advertise different labels, and claim a queued build for a different image or OS. But it can build only a repository that Chopin put in the queue. Chopin records the base only for the exact fields in its signed lease. Sandboxed repository setup commands cannot change the labels of the connector.

## Connector reference

This section is for connector implementers. It describes the builder HTTP requests and the verification rules of Chopin.

### Requests

Poll for base builds only when `GET /api/connector/version` returns both `snapshotImages: true` and `"baseBuilds": true`. With snapshot encryption on, `base-build` also has these requirements:

- The connector speaks connector protocol 10 or later, which seals the bases it builds. An older connector gets `204` and no job, so it never uploads a base that is not sealed.
- The connector reports that it keeps keys only in memory. If not, `base-build` returns `409 snapshot-keys-unfit`.

Authenticate both requests with the machine bearer token and the standard protocol headers of the connector.

Before it connects, the `chopin` connector waits up to 15 seconds for its snapshot engine to say that it reads keys from files. This applies to connectors with or without a Planner command. When the engine confirms it in time, the first `base-build` request after a cold boot already reports the keys. If the help times out or cannot start, the connector reports no keys and asks again before a later request. If the help ends without the key file options, or exits with an error, the connector reports no keys until it restarts.

The following table lists the two builder requests in sequence:

| Step               | Request                                                                                                                                         | Result                                                                           |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| 1. Ask for a build | `POST /api/connector/base-build` with the body `{}`                                                                                             | `200` and the job of the build, or `204` when this machine has nothing to build. |
| 2. Report the end  | `POST /api/connector/base-build/result` with the report, `{ "lease", "failed": true }`, or `{ "lease", "failed": true, "reason": "too-large" }` | `200` and the base that Chopin recorded, or `204` for a failed build.            |

These rules apply to the requests:

- If you call step 1 again while you hold an active lease, it returns the same job and commit, with new credentials.
- Store credentials expire in 15 minutes at most. As a result, renew them before they expire during long builds.
- After the lease expires or a base is recorded, step 1 returns `204` with no credentials.

Keep the standard work-poll connection of the connector open during the build. Builders accept no document work. If the connection of the machine drops, Chopin marks the builder as lost, and abandons its build.

#### The job

The following table lists the fields in the `200` response to step 1:

| Field         | Value                                                                                                                                                                                                                                                                                               |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lease`       | The builder lease, a [pool signed object](pool-signed-objects.md) that Chopin signs for purpose `builder-lease`. Give it to the helper without changes.                                                                                                                                             |
| `leaseId`     | The universally unique identifier (UUID) of the builder lease. Report results under this ID.                                                                                                                                                                                                        |
| `baseId`      | The UUID of the base, new for each lease.                                                                                                                                                                                                                                                           |
| `repository`  | `{ "id", "owner", "name" }`: the GitHub node ID, and the last known owner and name.                                                                                                                                                                                                                 |
| `commit`      | The head commit of the default branch, read when the builder got its lease. It is the same across lease renewals.                                                                                                                                                                                   |
| `github`      | `{ "token", "expiresAt" }`: a read-only GitHub App token for this repository. Chopin scopes it by the numeric GitHub ID for the node ID of the lease, never by name alone. Keep it on the host. Never write it into the image, the guest, or the base. Chopin revokes it when the builder is spent. |
| `os`          | `linux` or `windows`.                                                                                                                                                                                                                                                                               |
| `image`       | The target pool image, from the `image:` label of the machine.                                                                                                                                                                                                                                      |
| `expiresAt`   | The expiry timestamp of the lease, in ISO 8601 UTC.                                                                                                                                                                                                                                                 |
| `expiresInMs` | The remaining life of the lease in milliseconds, on the database clock of Chopin. Time the build from the time that you got the job plus `expiresInMs`. Do not compare `expiresAt` with the local clock, so that clock skew does not make the lease shorter.                                        |
| `store`       | `{ "url", "host", "credential" }`: the base prefix `REPOSITORY_ID/_bases/BASE_ID/`, and a credential that can only read, create, and write in that prefix.                                                                                                                                          |
| `encryption`  | Only with snapshot encryption on: `{ "base": { "version", "key" } }`. `key` is the base key of the repository, 32 bytes in base64url. Seal the base under it (see [The report](#the-report)). Keep it only in memory on the host. Never write it to a disk, the image, the guest, or the base.      |

The following table lists the fields of the signed `builder-lease` payload, in addition to `purpose` and `expiresAt`:

| Field         | Value                                                   |
| ------------- | ------------------------------------------------------- |
| `helperKeyId` | The key ID of the registered helper key of the machine. |
| `leaseId`     | The ID of the builder lease.                            |
| `baseId`      | The ID of the base.                                     |
| `repository`  | The GitHub node ID of the repository.                   |
| `os`          | `linux` or `windows`.                                   |
| `environment` | The pool image that the base is for.                    |

#### The report

Send a build report after you upload the base files under the prefix of the job. When snapshot encryption is off, the job has no `encryption`, and the base is published unsealed. When the job has `encryption`, upload the base sealed under its base key. The `chopin` connector writes the key to a new file, mode `0600`, in a new `0700` folder of its private folder in memory. Then it runs `atomic snapshots host publish --storage STORE_URL --encryption-key-file KEY_FILE`, where `KEY_FILE` is that file, and deletes the folder when the publish ends.

For a job with `encryption`, the connector never publishes a base that is not sealed. It checks that the machine can keep the key only in memory when it gets the job, and again before the publish. These conditions must be true:

- Swap is off.
- Core dumps go to a file, not to a program.
- The private folder in memory that `chopin connect` made is there.
- The snapshot engine reads key files.

If a check fails, the connector publishes nothing and reports the build as failed.

Chopin can take up to 4 minutes to answer a report of a sealed base, because it reads the compact image whole. It keeps the connection of a report open for 240 seconds, counted from when the report arrives. It stops the read if the connector closes the connection first, or if a handover of the server abandons the report. Then the connector sends the report again. The `chopin` connector waits up to 250 seconds for each answer.

If Chopin refuses a report of a base, or does not answer it after three tries, the connector then reports the build as failed with `{ "lease", "failed": true }`, so that the lease closes. That report is tried like any other, and can fail too. Then the lease stays open until it expires. If Chopin recorded the base before, the base stays recorded, and the failure gets `409 run-unknown`.

A report of a build that succeeded includes these fields:

- `lease`: The ID of the builder lease.
- `attestation`: A `base` object that the helper signed with the registered helper key of the machine. It contains these items:
  - The exact `repository`, `os`, `environment`, and `baseId` from the lease.
  - The `digest`, 64 lowercase hex characters.
  - The `position` that the helper counted: `1` for a clean clone before the setup, `2` after the setup.
  - For disks built from a guest base, also `guestBase`: the digest of the guest-base pool image, 64 lowercase hex characters. It is necessary for Windows bases, and omitted for Linux bases built in place.
- `setup`: `{ "ok": true }` (with `position: 2`), or one of these failure objects (with `position: 1`):
  - `{ "ok": false, "step", "exitCode" }`: `step` in `1`–`100`, and `exitCode` in `1`–`255`.
  - `{ "ok": false, "timedOut": true }`: The setup took more than its time budget.
  - `{ "ok": false, "unusable": "invalid" | "unsupported" | "failed" }`: The setup cannot be used. `invalid` means an invalid blueprint, and `unsupported` means a step uses an action the machine cannot run. `failed` means any other failure, including a failed step after step `100`.

    An older server can refuse `unusable` with `400 invalid-request`. Then send `{ "lease", "failed": true }` one time, so that the build closes quickly during deploys with mixed versions.

  Chopin accepts no free-form text from the machine for Chat notices.
- `contentId`: The base ID of the snapshot engine: `base-`, followed by 32 lowercase hex characters.
- `rawSha256` and `compactSha256`: The SHA-256 hashes of the raw and compact base images, 64 lowercase hex characters each.

The `200` response is `{ "base": { "id", "kind", "contentId", "rawSha256", "compactSha256" } }`. These rules apply to repeats:

- A repeat with a valid attestation that matches the recorded base returns the same `200` response. The signed digest, the kind, the guest base, the content ID, and both hashes must match.
- An attestation that is not valid, or that expired, still returns `403`.
- A valid report that does not match the recorded base returns `409 run-unknown`.

To report a build that made no base (for example, when the helper refused to create the image), send `{ "lease", "failed": true }`. When the helper refused the base as too large, add `"reason": "too-large"`. This is the only accepted reason literal. An older server can refuse `reason` with `400 invalid-request`. Then send `{ "lease", "failed": true }` again one time without `reason`, so that the build closes quickly during deploys with mixed versions.

### What Chopin records

Chopin records a base only when all of these conditions are true:

- The builder lease is active and not expired, and the machine is not lost, revoked, or spent.
- The request authenticates with the current token of the machine.
- The attestation verifies with the registered helper key of that machine, and matches the fields of the lease.
- `setup` agrees with `attestation.position`.
- Each `guestBase` is 64 lowercase hex characters, and Windows bases include `guestBase`.
- The snapshot engine descriptor at `bases/CONTENT_ID.json` under the base prefix matches the report and the lease. Chopin reads it with its own identity. These conditions must be true:
  - `baseId` is equal to `contentId`, which comes from `imageFormat` and `rawSha256`.
  - `rawSha256` and `compactSha256` match the report.
  - `compactKey` is equal to `data/sha256/`, plus the first two hex characters of `compactSha256`, plus `/`, plus `compactSha256`.
  - `os`, `repoUrl`, and `head` match the OS, the repository, and the commit of the lease.
  - The compact image exists at `compactKey`, with the exact size `compactBytes`.
- With snapshot encryption on, the base is sealed under the base key of its repository, as the snapshot engine seals it:
  - The descriptor is an `ATENC2` envelope that the engine sealed for the name `bases/CONTENT_ID.json` under that key. Chopin opens it before it does those checks.
  - The compact image is stored under its keyed name, `data/keyed/`, not at `compactKey`. Chopin reads it whole and opens its envelope. The envelope must have the ID of that key, and its tag must authenticate the image for the name `compactKey` and the hash `compactSha256`. The image inside must be `compactBytes` long, with the SHA-256 hash `compactSha256`.

  No Planner can read a base that was published without the key, or under another key. Chopin refuses such a base with `403 attestation-invalid`.

If the descriptor or the compact image is not present yet, Chopin returns `409 base-missing`. If either does not agree with the report or the lease, Chopin returns `403 attestation-invalid`, and records nothing.

Chopin never holds the image, so it cannot calculate the `digest` of the helper itself. Machines that use the base get a `record` that Chopin signed, with the attested `digest`. Their helper checks it against the downloaded image before it uses the image. This prevents the use of an image that has no attestation.

Chopin keeps `guestBase` without changes with the base. It copies it into each wake record for chains built from that base. See [Records a helper uses to restore files](pool-signed-objects.md#records-a-helper-uses-to-restore-files).

Chopin records one base at most for each builder lease, across slots. Recorded bases do not change. After Chopin records a base or gets a failure report, the builder is spent.

### Refusals

The following table lists the error codes that the base-build endpoints return in `error`:

| Status | `error`                      | Meaning                                                                                                                                                   |
| ------ | ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `404`  | `not-found`                  | Snapshot images are off, or no snapshot store is set.                                                                                                     |
| `403`  | `attestation-required`       | The machine has no registered helper key.                                                                                                                 |
| `403`  | `attestation-invalid`        | The attestation does not verify with the helper key of the machine, or does not name what the lease builds. Or, its position does not agree with `setup`. |
| `403`  | `repository-forbidden`       | The App cannot read the repository that the lease builds, so Chopin gives no clone credential.                                                            |
| `409`  | `snapshot-keys-unfit`        | Snapshot encryption is on, and the connector did not report that it keeps keys only in memory.                                                            |
| `409`  | `base-missing`               | The store holds no files under the prefix of the base yet. Upload them, and then report again.                                                            |
| `409`  | `run-unknown`                | The machine holds no such builder lease. It ended, or Chopin recorded a base for it and the report is not the recorded one.                               |
| `400`  | `invalid-request`            | The request does not have one of the forms that this guide describes.                                                                                     |
| `503`  | `snapshot-store-unavailable` | Chopin cannot get to the snapshot store. Try again later.                                                                                                 |
| `503`  | `snapshot-keys-unavailable`  | Snapshot encryption is on, and Chopin cannot open the base key of the repository now. Try again after the `Retry-After` time.                             |

<a id="whats-next"></a>

## Next steps

- To pair pool machines and register their helper keys, see [Pair Azure pool machines for snapshot images](pool-image-pairing.md).
- To verify signed objects in a different implementation, see [Pool signed objects](pool-signed-objects.md).
