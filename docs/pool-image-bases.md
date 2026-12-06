# Build repository bases on pool builders

If you operate an Azure pool with snapshot images or implement a pool connector, use this guide to see how Chopin builds a repository's base on a pool machine and records it. A base is a clone of a repository with its setup done. A Planner's files on a pool machine start from it.

This guide covers when Chopin asks for a base, the builder that makes it, the two connector requests, and what Chopin records. It doesn't cover how a connector runs a repository's setup, or how a Planner restores its files from a base.

## Before you begin

Chopin builds bases only when all of these hold:

- `SNAPSHOT_IMAGES=on`, with pairing set up as [Pair Azure pool machines for snapshot images](pool-image-pairing.md) describes.
- `SNAPSHOT_STORE_URL` names the snapshot store. See [Planner snapshot store](self-hosting.md#planner-snapshot-store-snapshot_store_url).
- Each pool VM reports the pool image it was made from as one capability label, `image:NAME`, beside its OS and size labels, where `NAME` is the image's version. For example, a VM made from image version `2026.1205.1345` reports `image:2026.1205.1345`.
- The GitHub App for Chopin is installed on the repository, so Chopin can read the commit to build and hand the builder a credential to clone it.

A pool machine without an `image:` label isn't leased as a builder, and its Planners get no base. They start from a plain clone, as they do with snapshot images off. The `image:` label describes the machine only: never add it to a document's needs.

## When Chopin builds a base

Chopin keeps one current base per repository, OS, and pool image. It asks for a build when a Planner on a pool machine asks for its repository's base and either of these holds:

- No base is recorded for that repository and the machine's OS and image.
- The current base was recorded 24 hours ago or more. The current base keeps serving while the new one builds.

A new pool image needs a new base, so the first Planner of a repository on a new image asks for one.

Chopin builds one base at a time for each repository, OS, and image. A build that leaves no base isn't asked for again for one hour, and neither is one whose repository the App can't read.

## Builders

A builder is a spare pool machine leased for one base build. Chopin leases a spare as a builder only when it has a registered helper key, is connected and taking launches, isn't draining, was made at its OS's pool size, and reports the image the build is for.

A builder works differently from a document's runner:

- It runs one base build and nothing else. No document's launch or credential ever reaches it. Its only credentials are for its own base's prefix in the store and for cloning its one repository.
- It's spent as soon as its build ends, or when its machine is lost or revoked. It's never a spare again, and a runner never becomes a builder.
- Its lease ends one hour after Chopin leases it. Chopin records no base after that, so a builder whose build is still going then is spent too, and the build counts as one that left no base.

The pool's scaler replaces a spent builder as it replaces any spent VM.

## Connector protocol

A server that builds bases answers `"baseBuilds": true` from `GET /api/connector/version`. Without it, don't ask for a build. The connector asks for a build with its machine token, then reports how the build ended. Both requests need the connector's usual protocol headers.

Make these two requests in order:

| Step               | Request                                                                                   | Result                                                                              |
| ------------------ | ----------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| 1. Ask for a build | `POST /api/connector/base-build` with the body `{}`                                       | `200` and the build's job, or `204` when there's nothing for this machine to build. |
| 2. Report the end  | `POST /api/connector/base-build/result` with the report, or `{ "lease", "failed": true }` | `200` and the base Chopin recorded, or `204` for a failed build.                    |

A builder that asks again while it holds its lease gets the same job, with the same commit and new credentials. A store credential lasts 15 minutes at most, so ask again before it expires while the build runs. After the lease ends, or after Chopin records its base, the answer is `204` and holds no credential.

A builder's connector keeps its connection to Chopin open while it builds, as every pool machine does, by polling for work: a builder takes none. A builder whose machine's connection ends is lost, and its build with it.

### The job

The `200` answer to step 1 holds these fields:

| Field        | Value                                                                                                                                                                                                                                                                                                                                           |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lease`      | The builder lease, a [pool signed object](pool-signed-objects.md) that Chopin signs for the purpose `builder-lease`. Pass it to the helper unchanged.                                                                                                                                                                                           |
| `leaseId`    | The builder lease's ID, a universally unique identifier (UUID). Report the build under it.                                                                                                                                                                                                                                                      |
| `baseId`     | The base's ID, a UUID, new for each lease.                                                                                                                                                                                                                                                                                                      |
| `repository` | `{ "id", "owner", "name" }`: the repository's GitHub node ID, and its owner and name as Chopin last knew them.                                                                                                                                                                                                                                  |
| `commit`     | The commit to build: the head of the repository's default branch as Chopin read it when it leased the builder. It's the same on every answer for the lease.                                                                                                                                                                                     |
| `github`     | `{ "token", "expiresAt" }`: a GitHub App token that reads this repository's contents alone, to clone it. Chopin mints it for GitHub's number of the repository whose node ID the lease names, never by its name alone. Keep it on the host: never write it into the image, the guest, or the base. Chopin revokes it when the builder is spent. |
| `os`         | `linux` or `windows`.                                                                                                                                                                                                                                                                                                                           |
| `image`      | The pool image the base is for, as the machine's `image:` label names it.                                                                                                                                                                                                                                                                       |
| `expiresAt`  | When the builder lease ends, in ISO 8601 UTC.                                                                                                                                                                                                                                                                                                   |
| `store`      | `{ "url", "host", "credential" }`: the base's prefix in the store, `REPOSITORY_ID/_bases/BASE_ID/`, where `REPOSITORY_ID` is the repository's node ID and `BASE_ID` the base's, and a credential that reads, creates, and writes there alone.                                                                                                   |

The signed `builder-lease` holds these fields, besides `purpose` and `expiresAt`:

| Field         | Value                                              |
| ------------- | -------------------------------------------------- |
| `helperKeyId` | The key ID of the machine's registered helper key. |
| `leaseId`     | The builder lease's ID.                            |
| `baseId`      | The base's ID.                                     |
| `repository`  | The repository's GitHub node ID.                   |
| `os`          | `linux` or `windows`.                              |
| `environment` | The pool image the base is for.                    |

### The report

Report a base after its files are in the store under the job's prefix. The report holds these fields:

- `lease`: the builder lease's ID.
- `attestation`: the helper's signed object for the purpose `base`, signed with the machine's registered helper key. It holds exactly `repository`, `os`, `environment`, and `baseId`, as the builder lease names them; `digest`, the image's SHA-256 digest in 64 lowercase hexadecimal characters; and `position`, which of the lease's checkpoints it is: `1` for the clean clone before setup, `2` for the copy after setup. The helper counts the checkpoints itself.
- `setup`: `{ "ok": true }` when the repository's setup succeeded, reported with position `2`. Otherwise one of these, reported with position `1`:
  - `{ "ok": false, "step", "exitCode" }`, where `step` is the number of the setup step that failed, 1 to 100, and `exitCode` is its exit code, 1 to 255.
  - `{ "ok": false, "timedOut": true }`, when the setup didn't finish in time.

  Chopin takes no words from the machine for people's Chat.
- `contentId`: the id the snapshot engine gave the published base, `base-` and 32 lowercase hexadecimal characters.
- `rawSha256` and `compactSha256`: the SHA-256 of the published base's image and of its compact form, each in 64 lowercase hexadecimal characters.

The `200` answer is `{ "base": { "id", "kind", "contentId", "rawSha256", "compactSha256" } }`, as Chopin recorded the base. The same report sent again after Chopin recorded the base gets the same answer, so a connector can retry a report whose answer it didn't receive.

Report `{ "lease", "failed": true }` when the build made no base, for example when the helper refused to create its image.

## What Chopin records

Chopin records a base only when all of these hold:

- The machine still holds the builder lease: it hasn't expired, and the machine isn't lost, revoked, or spent.
- The report comes with the machine's current token.
- The attestation verifies with that machine's own registered helper key, and names exactly what the lease builds.
- The report's `setup` agrees with the attestation's `position`.
- The snapshot engine's descriptor of the base, `bases/CONTENT_ID.json` under the base's prefix, where `CONTENT_ID` is the report's `contentId`, says what the report says. Chopin reads it with its own identity and checks all of these:
  - `baseId` is `contentId`, which the engine derives from `imageFormat` and `rawSha256`.
  - `rawSha256` and `compactSha256` are the report's.
  - `compactKey` is the compact image's content address, `data/sha256/` and the first two characters of `compactSha256`, then all of it.
  - `os`, `repoUrl`, and `head` name the lease's OS, repository, and commit.
  - The compact image is in the store at `compactKey`, with exactly `compactBytes` bytes.

  When the descriptor or the compact image isn't there yet, Chopin answers `409 base-missing`. When either disagrees with the report or the lease, Chopin answers `403 attestation-invalid` and records nothing.

Chopin can't compute the helper's `digest` itself: the helper computes it from the image's blocks, and Chopin never holds the image. A machine that uses the base gets a record that Chopin signs from the attested `digest` alone. Its helper checks the downloaded image against that record before it makes any image from it. So an image published in place of the attested one is never used.

Chopin records one base per builder lease, even when two server slots receive the same report. A base is never changed or deleted after Chopin records it. After Chopin records the base, or the connector reports a failed build, the builder is spent.

A base's kind comes from which checkpoint the helper attested: the first is a plain clone (`"kind": "clone-only"`), and the second has the repository's setup done (`"kind": "blueprint"`). So a clean clone can't be labeled as a working setup. The current base is the last one recorded with its setup (`"kind": "blueprint"`), or the last plain clone if no base has its setup. When a plain clone becomes the current base, Chopin posts one line in the Chat of each document whose Planner waited for that build:

> Chopin couldn't prepare this repository: step 2 of its setup failed (exit 1). New sessions start from a plain clone of the repository until its setup is fixed.

When the setup didn't finish in time, the line says so instead:

> Chopin couldn't prepare this repository: its setup didn't finish in time. New sessions start from a plain clone of the repository until its setup is fixed.

The setup's fix belongs in the repository. Chopin builds the base again when a Planner asks for it 24 hours or more after the plain clone was recorded.

Whether the setup did its work is still the setup's own report: a setup that reports success without doing its work produces a base without setup, for that repository only, until the next successful build replaces it.

Each refusal names its reason:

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

## Builders in the pool's demand

`GET /api/pool/demand` shows a builder as `"leased": true` with `"builder": true`. After its build ends, it shows one of these as its `closeWhy`:

- `built`: the build ended with its base recorded.
- `start-deadline`: the connector reported a build that made no base.
- `max-life`: the lease ended before the build did.
- `gone`: its machine was lost or revoked.

A base build waiting for a builder appears in `unplaceable`, while some pool machine of its image is still in the pool. Its `needs` are its OS label, the pool's default labels, and the pool's size for that OS. When a spare can build it, the spare takes it instead, and the scaler adds no VM for it.

## Trust boundary

A builder's labels (`os:`, `size:`, and `image:`) are what its connector reports, as for every pool machine. If someone takes over a pool machine's connector, they can report other labels and take a waiting build of another pool image or OS. It still builds only a repository that Chopin queued, with that repository's own setup, and Chopin records the base only for exactly what its signed lease names. The repository's sandboxed setup can't change the labels.

## What's next

- To pair pool machines and register their helper keys, see [Pair Azure pool machines for snapshot images](pool-image-pairing.md).
- To verify signed objects in another implementation, see [Pool signed objects](pool-signed-objects.md).
