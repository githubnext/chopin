# Build repository bases on pool builders

If you operate an Azure pool with snapshot images, use this guide to set up repository bases and confirm that Chopin builds them. A base is a repository clone with its setup already run, used as the starting filesystem for Planners on pool machines.

This guide covers configuring base builds, build triggers (including setup-changing pushes), builder lifecycles, setup failures, and base storage. If you implement a pool connector, see [Connector reference](#connector-reference) for the builder requests and validation rules. This guide doesn't cover how a connector runs repository setup or how a Planner restores files from a base.

## Before you begin

Confirm these prerequisites before configuring base builds:

- `SNAPSHOT_IMAGES=on`, with pairing configured as described in [Pair Azure pool machines for snapshot images](pool-image-pairing.md).
- `SNAPSHOT_STORE_URL` points to your snapshot store. See [Planner snapshot store](self-hosting.md#planner-snapshot-store-snapshot_store_url).
- The GitHub App for Chopin is installed on the target repository so Chopin can read the commit and mint a read-only clone credential.
- You have a pool status token (`chopin_ps_…`) to query `GET /api/pool/machines` and `GET /api/pool/demand`. See [Server configuration and pool API](chopin-cli.md#server-configuration-and-pool-api).
- `curl` and `jq` are installed where you run verification commands, and `CHOPIN_URL` is set to your Chopin server origin (such as `https://chopin.example`).

## Set up bases

Chopin builds and reuses bases per OS and pool image, so every pool VM must advertise its image version. To label your pool image and verify base builds, follow these steps:

1. In your pool image build, add `--capability image:IMAGE_VERSION` to `chopin init`:

   ```sh
   CHOPIN_URL=https://CHOPIN_HOST chopin init --agent atomic \
     --capability image:IMAGE_VERSION
   ```

   Replace `CHOPIN_HOST` with your Chopin server's host and `IMAGE_VERSION` with a unique version for each image build, such as `2026.1205.1345`. Keep your other `chopin init` options. Every VM created from the image reports `image:IMAGE_VERSION` at boot alongside its size label.

2. Deploy the image to your pool.

3. Confirm that each pool VM reports exactly one `image:` label:

   ```sh
   curl -sS -H "Authorization: Bearer STATUS_TOKEN" \
     "$CHOPIN_URL/api/pool/machines" | jq '.[] | {label, capabilities}'
   ```

   Replace `STATUS_TOKEN` with your pool status token. Each VM's `capabilities` list must include `"image:IMAGE_VERSION"` once.

   VMs reporting zero or multiple `image:` labels never build bases, and their Planners fall back to plain clones. Chopin logs each misconfigured VM once with the fix:

   ```text
   chopin: pool machine MACHINE_NAME (MACHINE_ID) reports no `image:` label, so it builds no repository base and its Planners start from a plain clone. Add `--capability image:VERSION` to the `chopin init` that builds its pool image, where VERSION is the image's version.
   ```

   `MACHINE_NAME` and `MACHINE_ID` match the VM's name and ID from `GET /api/pool/machines`.

4. Open a document on a repository and send a message to its Planner. The first Planner for a repository on a new image queues a base build.

5. Confirm that Chopin built the base by polling until a builder shows `"closeWhy": "built"`:

   ```sh
   curl -sS -H "Authorization: Bearer STATUS_TOKEN" \
     "$CHOPIN_URL/api/pool/demand" | jq '.machines[] | select(.builder)'
   ```

   While building, the machine shows `"leased": true` and `"builder": true`. After Chopin records the base, the same machine shows `"closeWhy": "built"`, and subsequent Planners for that repository and image start from the base.

To trigger rebuilds automatically when a push changes repository setup, subscribe the GitHub App webhook to **Push** as described in [Build bases again after a push](authentication.md#build-bases-again-after-a-push).

If no machine becomes a builder, check the eligibility rules in [Builders](#builders). If the builder closes with another `closeWhy`, see [Builders in the pool's demand](#builders-in-the-pools-demand).

## When Chopin builds a base

Chopin maintains one current base per repository, OS, and pool image. It queues a build in three cases:

- **Planner request:** A Planner on a pool machine asks for its repository's base, and no base exists for that repository, OS, and image (or the current base is at least 24 hours old).
- **Setup-changing push:** A push to the default branch adds, modifies, or removes `.atomic/blueprint.yaml` (in any folder) or a recognized lockfile. Chopin rebuilds every base of that repository requested by a Planner in the last 7 days, regardless of age. This requires the GitHub App **Push** webhook (see [Build bases again after a push](authentication.md#build-bases-again-after-a-push)). Forced pushes, branch creations, or deliveries with 2,048 or more commits also trigger rebuilds because GitHub might omit changed files.
- **Hourly refresh:** Every hour, Chopin queues rebuilds for bases requested in the last 7 days whose current base is at least 24 hours old, so the first Planner of the day starts fresh. Inactive repositories stop rebuilding after 7 days. Chopin measures the 7-day window using the database clock across all server slots.

Chopin recognizes the following lockfiles in any directory: `bun.lock`, `bun.lockb`, `Cargo.lock`, `composer.lock`, `flake.lock`, `Gemfile.lock`, `go.sum`, `npm-shrinkwrap.json`, `package-lock.json`, `packages.lock.json`, `Pipfile.lock`, `pnpm-lock.yaml`, `poetry.lock`, `uv.lock`, and `yarn.lock`.

### Build scheduling, pacing, and retries

The following rules govern concurrent builds, push coalescing, and cooldowns:

- **One build at a time:** The current base continues serving while a replacement builds from the default branch head at lease time. A push while a build waits makes no extra work; a push while a build is running or reading the head queues one follow-up build.
- **Push pacing and deduplication:** Push-triggered builds start no sooner than 15 minutes after the previous build of that repository, OS, and image started (measured on the database clock), coalescing intermediate pushes. Chopin records each push once by its before/after commits and GitHub push timestamp across all server slots, forgets pushes after 7 days, and treats a push back to an earlier commit or a later push with the same change as new.
- **Writer failover:** Only the process holding the writer lease processes pushes, and wanted builds stay durable in PostgreSQL until a post-push build finishes. If a writer stops or a builder machine is lost, the next writer or builder retries immediately.
- **Failure cooldowns:** After a build ends with no recorded base, Chopin waits one hour (measured from build end on the database clock) before retrying unless a setup-changing push arrives. An unreadable repository also waits one hour in the active writer's memory (a new writer taking over might retry sooner). A base flagged too large by two distinct VMs isn't retried for that commit and image; see [When a base is too large to check](#when-a-base-is-too-large-to-check).

## Builders

A builder is a spare pool machine leased for a single base build. Chopin leases a spare as a builder only when it has a registered helper key, is connected and accepting launches, isn't draining, matches its OS's configured pool size, and advertises the target `image:` label.

Builders differ from document runners in three ways:

- **Strict isolation:** A builder runs one base build and nothing else. No document launch or user credential reaches it; it receives only credentials for its own base prefix in the snapshot store and for cloning the single target repository.
- **Single-use lifecycle:** A builder is spent as soon as its build finishes, or if the machine disconnects or is revoked. It never returns to the spare pool, and a document runner never becomes a builder.
- **One-hour lease limit:** Builder leases expire after one hour. Chopin records no base after expiry, marks the builder spent, and counts the build as leaving no base.

The pool scaler replaces spent builders the same way it replaces any spent VM.

## Builders in the pool's demand

`GET /api/pool/demand` reports an active builder with `"leased": true` and `"builder": true`. After the build ends, `closeWhy` reports one of the following values:

- `built`: The build ended and Chopin recorded its base.
- `start-deadline`: The connector reported a build that produced no base.
- `max-life`: The one-hour lease expired before the build finished.
- `gone`: The builder machine disconnected or was revoked.

A waiting base build appears in `unplaceable` while at least one pool machine with its image exists. Its `needs` list its OS label, the pool's default labels, and the pool's configured size for that OS. If an eligible spare is free, it claims the build without the scaler launching another VM.

## When a repository's setup fails

A builder clones the repository, then runs its blueprint setup. If setup fails or times out, Chopin records the clean pre-setup clone (`"kind": "clone-only"`), whereas a completed setup records `"kind": "blueprint"`. The current base is the newest `"blueprint"` base, or the newest `"clone-only"` base if no `"blueprint"` base exists.

When a plain clone becomes the current base, Chopin posts one notice in Chat for each document whose Planner waited for the build:

> Chopin couldn't prepare this repository: step 2 of its setup failed (exit 1). New sessions start from a plain clone of the repository until its setup is fixed.

When setup times out, Chopin posts this notice instead:

> Chopin couldn't prepare this repository: its setup didn't finish in time. New sessions start from a plain clone of the repository until its setup is fixed.

Fix the setup in the repository. Chopin queues a rebuild when a default-branch push changes `.atomic/blueprint.yaml` or a lockfile (with the webhook configured), or after the plain clone reaches 24 hours old when a Planner or the hourly refresh requests it. Push rebuilds still follow the 7-day activity window and 15-minute pacing described in [When Chopin builds a base](#when-chopin-builds-a-base).

Chopin trusts the setup command's exit status: a setup script that exits `0` without completing its work produces a `"blueprint"` base for that repository until the next successful build replaces it.

## When a base is too large to check

A builder's pool image helper checks every base it saves. If the base exceeds the helper's size limit, the builder reports the failure to Chopin and logs the helper's message (including the base size and limit) locally:

```text
The pool image helper found this repository's base too large to check: HELPER_MESSAGE
```

`HELPER_MESSAGE` is the text returned by the helper on the pool VM. Helper wording stays on the pool machine; Chopin receives only the `"too-large"` reason code.

To prevent a single bad machine from blocking a repository, Chopin requires two confirmations:

- **First report:** Retried on another builder after one hour, like any build that left no base.
- **Second distinct pool VM:** After builders on two different pool VMs report the same commit and image as too large (each VM counts once, regardless of re-pairings), Chopin stops building that commit on that image. Reports persist with builder leases across server restarts and slots.
- **Chat notice:** When the refusal becomes final, Chopin posts one line in Chat for each waiting document (at most once per document, commit, and image across asks and restarts):

> Chopin couldn't build this repository's base at commit ccccccc: the machine image's helper found it too large to check. New sessions start from a plain clone of the repository until its default branch moves to another commit or the machine image changes. The log of the machine that built it has the size and the limit.

Planners asking within the next hour start no build. Later asks check the default branch head: if it's still the refused commit, no builder is leased and any unnotified waiting document receives the notice. Pushes back to that commit don't trigger builds either.

Chopin builds the base again after the default branch moves to a new commit or the pool runs a different image version. To resolve the limit, shrink the repository checkout and setup, or raise the helper limit in a new pool image.

## Storage that bases take

Recorded bases are immutable. Each rebuild adds one base — scheduled at most once per day per active repository, OS, and pool image, plus rebuilds triggered by setup-changing pushes spaced at least 15 minutes apart — taking roughly `compactBytes` from the base descriptor.

The snapshot store's hourly cleanup removes `REPOSITORY/_bases/BASE_ID/` after no Planner needs it. Cleanup retains every base matching any of the following conditions:

- The current base for an OS and pool image (newest `"blueprint"` base, else newest `"clone-only"` base).
- The starting base of any document's Planner chain, even after a newer base replaces it.
- Any base referenced by a recorded save on a current chain.

Cleanup also deletes folders from failed builds after their builders end, and skips a repository while any of its builds is in progress. See the cleanup rules in [Self-hosting](self-hosting.md#how-the-snapshot-store-works).

Don't delete bases from the store manually: a Planner's saved files might still depend on an older base.

## Trust boundary

A builder's labels (`os:`, `size:`, and `image:`) come from its connector, as on every pool machine. A compromised connector could advertise different labels and claim a queued build for another image or OS, but it can build only a repository Chopin queued, and Chopin records the base only for the exact fields in its signed lease. Sandboxed repository setup commands can't alter connector labels.

## Connector reference

This section is for connector implementers. It documents the builder HTTP requests and Chopin's verification rules.

### Requests

Poll for base builds only when `GET /api/connector/version` returns `"baseBuilds": true`. Authenticate both requests with the machine bearer token and standard connector protocol headers.

The following table lists the two builder requests in order:

| Step               | Request                                                                                                                                         | Result                                                                              |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| 1. Ask for a build | `POST /api/connector/base-build` with the body `{}`                                                                                             | `200` and the build's job, or `204` when there's nothing for this machine to build. |
| 2. Report the end  | `POST /api/connector/base-build/result` with the report, `{ "lease", "failed": true }`, or `{ "lease", "failed": true, "reason": "too-large" }` | `200` and the base Chopin recorded, or `204` for a failed build.                    |

Calling step 1 again while holding an active lease returns the same job and commit with refreshed credentials. Store credentials expire in at most 15 minutes, so renew before expiry during long builds. After the lease expires or a base is recorded, step 1 returns `204` with no credentials.

Keep the connector's standard work-poll connection open while building (builders take no document work). If the machine's connection drops, the builder is marked lost and its build is abandoned.

#### The job

The following table lists the fields in the `200` response to step 1:

| Field         | Value                                                                                                                                                                                                                                                |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lease`       | The builder lease, a [pool signed object](pool-signed-objects.md) signed by Chopin for purpose `builder-lease`. Pass it to the helper unchanged.                                                                                                     |
| `leaseId`     | Universally unique identifier (UUID) for the builder lease. Report results under this ID.                                                                                                                                                            |
| `baseId`      | UUID for the base, fresh per lease.                                                                                                                                                                                                                  |
| `repository`  | `{ "id", "owner", "name" }`: GitHub node ID and last known owner and name.                                                                                                                                                                           |
| `commit`      | Default-branch head commit read when the builder was leased. Identical across lease renewals.                                                                                                                                                        |
| `github`      | `{ "token", "expiresAt" }`: Read-only GitHub App token scoped to this repository by GitHub numeric ID for the lease's node ID, never by name alone. Keep on the host; never write into the image, guest, or base. Revoked when the builder is spent. |
| `os`          | `linux` or `windows`.                                                                                                                                                                                                                                |
| `image`       | Target pool image from the machine's `image:` label.                                                                                                                                                                                                 |
| `expiresAt`   | Lease expiry timestamp in ISO 8601 UTC.                                                                                                                                                                                                              |
| `expiresInMs` | Remaining lease lifetime in milliseconds on Chopin's database clock. Time the build from receipt time plus `expiresInMs`, not `expiresAt` against the local clock, so clock skew doesn't cut the lease short.                                        |
| `store`       | `{ "url", "host", "credential" }`: Base prefix `REPOSITORY_ID/_bases/BASE_ID/` and a credential limited to reading, creating, and writing within that prefix.                                                                                        |

The following table lists the signed `builder-lease` payload fields in addition to `purpose` and `expiresAt`:

| Field         | Value                                              |
| ------------- | -------------------------------------------------- |
| `helperKeyId` | The key ID of the machine's registered helper key. |
| `leaseId`     | The builder lease's ID.                            |
| `baseId`      | The base's ID.                                     |
| `repository`  | The repository's GitHub node ID.                   |
| `os`          | `linux` or `windows`.                              |
| `environment` | The pool image the base is for.                    |

#### The report

Send a build report after uploading base files under the job's prefix. A successful report includes the following fields:

- `lease`: Builder lease ID.
- `attestation`: Helper-signed `base` object signed with the machine's registered helper key, containing exact `repository`, `os`, `environment`, and `baseId` from the lease, the 64-character lowercase hex `digest`, and the helper-counted `position` (`1` for clean clone before setup; `2` after setup). Disks built from a guest base also include `guestBase` (64-character lowercase hex guest-base pool image digest: required for Windows bases, omitted for in-place Linux bases).
- `setup`: `{ "ok": true }` (with `position: 2`), or one of the following failure objects (with `position: 1`):
  - `{ "ok": false, "step", "exitCode" }`: `step` in `1`–`100`, `exitCode` in `1`–`255`.
  - `{ "ok": false, "timedOut": true }`: Setup exceeded its time budget.

  Chopin accepts no free-form text from the machine for Chat notices.
- `contentId`: Snapshot engine base ID (`base-` followed by 32 lowercase hex characters).
- `rawSha256` and `compactSha256`: 64-character lowercase hex SHA-256 hashes of the raw and compact base images.

The `200` response is `{ "base": { "id", "kind", "contentId", "rawSha256", "compactSha256" } }`. Retrying an identical report after recording returns the same `200` response; a differing report (including a different `guestBase`) returns `409 run-unknown`.

To report a build that produced no base (for example, when the helper refused to create the image), send `{ "lease", "failed": true }`. When the helper refused the base as too large, add `"reason": "too-large"` (the only accepted reason literal). If an older server rejects `reason` with `400 invalid-request`, resend `{ "lease", "failed": true }` once without `reason` so the build closes promptly during mixed-version deploys.

### What Chopin records

Chopin records a base only when all of the following conditions hold:

- The builder lease is active, unexpired, and the machine isn't lost, revoked, or spent.
- The request authenticates with the machine's current token.
- The attestation verifies with that machine's registered helper key and matches the lease fields.
- `setup` agrees with `attestation.position`.
- Any `guestBase` is 64 lowercase hex characters, and Windows bases include `guestBase`.
- The snapshot engine descriptor at `bases/CONTENT_ID.json` under the base prefix (read by Chopin with its own identity) matches the report and lease:
  - `baseId` equals `contentId`, derived from `imageFormat` and `rawSha256`.
  - `rawSha256` and `compactSha256` match the report.
  - `compactKey` equals `data/sha256/` + first two hex characters of `compactSha256` + `/` + `compactSha256`.
  - `os`, `repoUrl`, and `head` match the lease's OS, repository, and commit.
  - The compact image exists at `compactKey` with exact size `compactBytes`.

If the descriptor or compact image isn't present yet, Chopin returns `409 base-missing`. If either disagrees with the report or lease, Chopin returns `403 attestation-invalid` and records nothing.

Because Chopin never holds the image, it can't compute the helper's `digest` itself. Machines using the base receive a Chopin-signed `record` containing the attested `digest`, which their helper checks against the downloaded image before using it — preventing an unattested image from being substituted.

Chopin preserves `guestBase` unchanged with the base and copies it into every wake record for chains built from that base; see [Records a helper uses to restore files](pool-signed-objects.md#records-a-helper-uses-to-restore-files).

Chopin records at most one base per builder lease across slots. Recorded bases are immutable. After recording a base or receiving a failure report, the builder is spent.

### Refusals

The following table lists error codes returned in `error` by the base-build endpoints:

| Status | `error`                      | Meaning                                                                                                                                       |
| ------ | ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `404`  | `not-found`                  | Snapshot images are off, or no snapshot store is set.                                                                                         |
| `403`  | `attestation-required`       | The machine has no registered helper key.                                                                                                     |
| `403`  | `attestation-invalid`        | The attestation doesn't verify with the machine's helper key, doesn't name what the lease builds, or its position doesn't agree with `setup`. |
| `403`  | `repository-forbidden`       | The App can't read the repository the lease builds, so Chopin hands out no clone credential.                                                  |
| `409`  | `base-missing`               | The store holds no files under the base's prefix yet. Upload them, then report again.                                                         |
| `409`  | `run-unknown`                | The machine holds no such builder lease: it has ended, or a base was recorded for it and the report isn't the one recorded.                   |
| `400`  | `invalid-request`            | The request isn't one of the shapes this guide describes.                                                                                     |
| `503`  | `snapshot-store-unavailable` | Chopin can't reach the snapshot store. Try again later.                                                                                       |

## What's next

- To pair pool machines and register their helper keys, see [Pair Azure pool machines for snapshot images](pool-image-pairing.md).
- To verify signed objects in another implementation, see [Pool signed objects](pool-signed-objects.md).
