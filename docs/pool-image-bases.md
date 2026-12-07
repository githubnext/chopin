# Build repository bases on pool builders

If you operate an Azure pool with snapshot images, use this guide to set up repository bases and confirm that Chopin builds them. A base is a clone of a repository with its setup done. A Planner's files on a pool machine start from it.

This guide covers setting up bases, when Chopin builds one, including after a push that changes the repository's setup, the builders that build it, a setup that fails, and the storage bases take. If you implement a pool connector, see [Connector reference](#connector-reference) for the requests and what Chopin records. This guide doesn't cover how a connector runs a repository's setup, or how a Planner restores its files from a base.

## Before you begin

Make sure that all of these hold:

- `SNAPSHOT_IMAGES=on`, with pairing set up as [Pair Azure pool machines for snapshot images](pool-image-pairing.md) describes.
- `SNAPSHOT_STORE_URL` names the snapshot store. See [Planner snapshot store](self-hosting.md#planner-snapshot-store-snapshot_store_url).
- The GitHub App for Chopin is installed on the repository, so Chopin can read the commit to build and hand the builder a credential to clone it.
- You have a pool status token (`chopin_ps_…`) to read `GET /api/pool/machines` and `GET /api/pool/demand`. See [Server configuration and pool API](chopin-cli.md#server-configuration-and-pool-api).
- `curl` and `jq` are installed where you run the checks, and `CHOPIN_URL` is set there to your Chopin server's origin, such as `https://chopin.example`.

## Set up bases

Chopin builds and uses bases per OS and pool image, so each pool VM must report the image it was made from. To label your pool image and confirm that bases build, follow these steps:

1. In your pool image's build, add the image's version as a capability to the `chopin init` command:

   ```sh
   CHOPIN_URL=https://CHOPIN_HOST chopin init --agent atomic \
     --capability image:IMAGE_VERSION
   ```

   Replace `CHOPIN_HOST` with your Chopin server's host, and `IMAGE_VERSION` with a version that's new for each image you build, such as `2026.1205.1345`. Keep your other `chopin init` options. Every VM made from the image reports `image:IMAGE_VERSION` when it connects at boot, beside the size label its boot adds.

2. Deploy the image to your pool.

3. Confirm that each pool VM reports one `image:` label. Run this command:

   ```sh
   curl -sS -H "Authorization: Bearer STATUS_TOKEN" \
     "$CHOPIN_URL/api/pool/machines" | jq '.[] | {label, capabilities}'
   ```

   Replace `STATUS_TOKEN` with your pool status token. Each VM's `capabilities` include `"image:IMAGE_VERSION"` once.

   A VM that reports no `image:` label, or more than one, builds no base, and its Planners start from a plain clone. Chopin logs each such VM once, with the fix. For a VM with no label, the log says:

   ```text
   chopin: pool machine MACHINE_NAME (MACHINE_ID) reports no `image:` label, so it builds no repository base and its Planners start from a plain clone. Add `--capability image:VERSION` to the `chopin init` that builds its pool image, where VERSION is the image's version.
   ```

   `MACHINE_NAME` and `MACHINE_ID` are the VM's name and ID, as `GET /api/pool/machines` lists them.

4. Open a document on a repository, and send a message to its Planner. The first Planner of a repository on a new image asks for the repository's base.

5. Confirm that Chopin built the base. Run this command until a machine shows `"closeWhy": "built"`:

   ```sh
   curl -sS -H "Authorization: Bearer STATUS_TOKEN" \
     "$CHOPIN_URL/api/pool/demand" | jq '.machines[] | select(.builder)'
   ```

   While the base builds, one machine shows `"leased": true` and `"builder": true`. After Chopin records the base, the same machine shows `"closeWhy": "built"`. The next Planner of that repository on that image starts from the base.

To have a push that changes the repository's setup build its bases again, also subscribe the GitHub App's webhook to **Push**, as [Build bases again after a push](authentication.md#build-bases-again-after-a-push) describes.

If no machine becomes a builder, check the conditions in [Builders](#builders). If the builder closes with another `closeWhy`, see [Builders in the pool's demand](#builders-in-the-pools-demand).

## When Chopin builds a base

Chopin keeps one current base per repository, OS, and pool image. It asks for a build in three cases:

- **A Planner asks for its base.** A Planner on a pool machine asks for its repository's base, and no base is recorded for that repository and the machine's OS and image, or the current base was recorded 24 hours ago or more. A new pool image needs a new base, so the first Planner of a repository on a new image asks for one.
- **A push changes the repository's setup.** A push to the repository's default branch adds, changes, or removes `.atomic/blueprint.yaml` in any folder, or a lockfile (see the list that follows). Chopin then builds every base of that repository that a Planner asked for in the last 7 days, however recent. Chopin learns of the push from the GitHub App's webhook, so it needs the webhook set up with the **Push** event, as [Build bases again after a push](authentication.md#build-bases-again-after-a-push) describes. When the delivery doesn't list all the push's changes, as for a forced push or one of 2,048 commits or more, Chopin builds the bases too.
- **The daily pass.** Once an hour, Chopin asks for a build of each base a Planner asked for in the last 7 days whose current base was recorded 24 hours ago or more, so the first Planner of the day doesn't start from yesterday's base. A repository no Planner asks for in 7 days stops being built. Chopin counts these 7 days by the database's clock, whichever server process recorded the ask or took the push, so processes whose clocks differ agree on them.

Chopin treats these files as lockfiles, in any folder: `bun.lock`, `bun.lockb`, `Cargo.lock`, `composer.lock`, `flake.lock`, `Gemfile.lock`, `go.sum`, `npm-shrinkwrap.json`, `package-lock.json`, `packages.lock.json`, `Pipfile.lock`, `pnpm-lock.yaml`, `poetry.lock`, `uv.lock`, and `yarn.lock`.

The current base keeps serving while a new one builds. Chopin builds one base at a time for each repository, OS, and image, from the default branch's head as the builder takes the build. A push while a build waits changes nothing, since the build takes the latest head; a push while a build runs, or while its builder reads the head, asks for one more build after it. A build that a push asks for starts no sooner than 15 minutes after the last build of that repository, OS, and image started, by the database's clock, on any server process, and the pushes in between are built together, so one repository's pushes don't take every spare machine. Chopin keeps each push in its database once, by the commits it moved the branch from and to and GitHub's time of the push, whichever server process GitHub delivered it to: the same push delivered again builds nothing, while a push back to an earlier commit, or the same change pushed again later, builds again. The process holding the writer lease takes each push, and the base stays wanted in the database until a build that read the repository after the push ends, recorded or not. A writer that stops first, or a builder machine that is lost, leaves it to the next. If the repository can't be read, the build is tried again after the hour's wait. Chopin forgets a push it took after 7 days; delivered again after that, it builds once more. A build that leaves no base isn't asked for again for one hour, unless a new push changes the setup, and neither is one whose repository the App can't read. The hour after a build that left no base runs from when it ended, by the database's clock, so a server process that takes over the writer lease meanwhile waits it out too; a build whose builder machine was lost is asked for again at once. The hour after a repository the App couldn't read is kept by the server process that holds the writer lease, so one that takes over may try the repository again sooner. A base that builders on two pool VMs found too large to check isn't built again at that commit on that image at all, as [When a base is too large to check](#when-a-base-is-too-large-to-check) describes.

## Builders

A builder is a spare pool machine leased for one base build. Chopin leases a spare as a builder only when it has a registered helper key, is connected and taking launches, isn't draining, was made at its OS's pool size, and reports the image the build is for.

A builder works differently from a document's runner:

- It runs one base build and nothing else. No document's launch or credential ever reaches it. Its only credentials are for its own base's prefix in the store and for cloning its one repository.
- It's spent as soon as its build ends, or when its machine is lost or revoked. It's never a spare again, and a runner never becomes a builder.
- Its lease ends one hour after Chopin leases it. Chopin records no base after that, so a builder whose build is still going then is spent too, and the build counts as one that left no base.

The pool's scaler replaces a spent builder as it replaces any spent VM.

## Builders in the pool's demand

`GET /api/pool/demand` shows a builder as `"leased": true` with `"builder": true`. After its build ends, it shows one of these as its `closeWhy`:

- `built`: the build ended with its base recorded.
- `start-deadline`: the connector reported a build that made no base.
- `max-life`: the lease ended before the build did.
- `gone`: its machine was lost or revoked.

A base build waiting for a builder appears in `unplaceable`, while some pool machine of its image is still in the pool. Its `needs` are its OS label, the pool's default labels, and the pool's size for that OS. When a spare can build it, the spare takes it instead, and the scaler adds no VM for it.

## When a repository's setup fails

A builder clones the repository, then runs its setup. When the setup fails or doesn't finish in time, Chopin records the plain clone instead (`"kind": "clone-only"`), and a base with its setup done is `"kind": "blueprint"`. The current base is the last one recorded with its setup (`"kind": "blueprint"`), or the last plain clone if no base has its setup. When a plain clone becomes the current base, Chopin posts one line in the Chat of each document whose Planner waited for that build:

> Chopin couldn't prepare this repository: step 2 of its setup failed (exit 1). New sessions start from a plain clone of the repository until its setup is fixed.

When the setup didn't finish in time, the line says so instead:

> Chopin couldn't prepare this repository: its setup didn't finish in time. New sessions start from a plain clone of the repository until its setup is fixed.

The setup's fix belongs in the repository. Chopin asks for the base again when a push to the default branch changes `.atomic/blueprint.yaml` or a lockfile, with the webhook set up, or when a Planner or the daily pass asks for it once the plain clone is 24 hours old. The build then starts as [When Chopin builds a base](#when-chopin-builds-a-base) describes: for a push, only for a repository a Planner asked for in the last 7 days, and no sooner than 15 minutes after the last build of that base started.

Whether the setup did its work is still the setup's own report: a setup that reports success without doing its work produces a base without setup, for that repository only, until the next successful build replaces it.

## When a base is too large to check

A builder's pool image helper checks each base it saves. When the base is too large for the helper to check, the builder reports so to Chopin, and its own log keeps the helper's words, which name the base's size and the helper's limit:

```text
The pool image helper found this repository's base too large to check: <the helper's words>
```

No single machine's word stops a build. A first builder's report is retried like any build that left no base, an hour later, on another builder. Once builders on two different pool VMs have reported the base at that commit too large, Chopin doesn't build it again at that commit on that image, since every build would be refused the same way. Each pool VM counts once, however often it pairs again. Chopin keeps each report with its builder's lease, so the refusal holds across server restarts and on every server process. When the refusal becomes final, Chopin posts one line in the Chat of each document whose Planner waited for that build:

> Chopin couldn't build this repository's base at commit ccccccc: the machine image's helper found it too large to check. New sessions start from a plain clone of the repository until its default branch moves to another commit or the machine image changes. The log of the machine that built it has the size and the limit.

A Planner that asks for the base within the next hour starts no build. After that, its ask starts a build as usual. If the default branch's head is still that commit, no builder is leased, and Chopin posts the same line in the Chat of each waiting document that hasn't been told about that commit and machine image yet. A document is told at most once for a given commit and machine image, even across later asks or server restarts. A push back to that commit builds nothing either, and the base is no longer wanted for it.

Chopin builds the base again once the repository's default branch moves to another commit, or on a pool machine of another image. To fix it, make the repository's checkout and setup smaller, or raise the helper's limit in a new pool image. The helper's words stay on the pool machine: Chopin is told only that the base was too large.

## Storage that bases take

Chopin never changes a base it records. Each rebuild adds one base, at most one a day for each repository, OS, and pool image that Planners use. Each base adds about the size of its compact image, which the base's descriptor in the store gives as `compactBytes`.

The snapshot store's hourly cleanup deletes a base's folder, `REPOSITORY/_bases/BASE_ID/`, once no Planner needs it. A cleanup keeps every base that is one of these:

- The current base of an OS and a pool image: the newest base with its setup done, else the newest plain clone.
- The base that a document's Planner chain starts from, even when a newer base replaced it.
- The base that a recorded save of a current chain names.

A cleanup also deletes the folder of a build that recorded no base, once its builder has ended. It cleans a repository's bases only while none of its builds is under way. See the cleanup rules in [Self-hosting](self-hosting.md#how-the-snapshot-store-works).

Don't delete bases from the store yourself: a Planner's saved files may still start from one that a newer base replaced.

## Trust boundary

A builder's labels (`os:`, `size:`, and `image:`) are what its connector reports, as for every pool machine. If someone takes over a pool machine's connector, they can report other labels and take a waiting build of another pool image or OS. It still builds only a repository that Chopin queued, with that repository's own setup, and Chopin records the base only for exactly what its signed lease names. The repository's sandboxed setup can't change the labels.

## Connector reference

This section is for connector implementers. It lists the requests a builder makes and what Chopin checks before it records a base.

### Requests

A server that builds bases answers `"baseBuilds": true` from `GET /api/connector/version`. Without it, don't ask for a build. The connector asks for a build with its machine token, then reports how the build ended. Both requests need the connector's usual protocol headers.

Make these two requests in order:

| Step               | Request                                                                                                                                         | Result                                                                              |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| 1. Ask for a build | `POST /api/connector/base-build` with the body `{}`                                                                                             | `200` and the build's job, or `204` when there's nothing for this machine to build. |
| 2. Report the end  | `POST /api/connector/base-build/result` with the report, `{ "lease", "failed": true }`, or `{ "lease", "failed": true, "reason": "too-large" }` | `200` and the base Chopin recorded, or `204` for a failed build.                    |

A builder that asks again while it holds its lease gets the same job, with the same commit and new credentials. A store credential lasts 15 minutes at most, so ask again before it expires while the build runs. After the lease ends, or after Chopin records its base, the answer is `204` and holds no credential.

A builder's connector keeps its connection to Chopin open while it builds, as every pool machine does, by polling for work: a builder takes none. A builder whose machine's connection ends is lost, and its build with it.

#### The job

The `200` answer to step 1 holds these fields:

| Field         | Value                                                                                                                                                                                                                                                                                                                                           |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lease`       | The builder lease, a [pool signed object](pool-signed-objects.md) that Chopin signs for the purpose `builder-lease`. Pass it to the helper unchanged.                                                                                                                                                                                           |
| `leaseId`     | The builder lease's ID, a universally unique identifier (UUID). Report the build under it.                                                                                                                                                                                                                                                      |
| `baseId`      | The base's ID, a UUID, new for each lease.                                                                                                                                                                                                                                                                                                      |
| `repository`  | `{ "id", "owner", "name" }`: the repository's GitHub node ID, and its owner and name as Chopin last knew them.                                                                                                                                                                                                                                  |
| `commit`      | The commit to build: the head of the repository's default branch as Chopin read it when it leased the builder. It's the same on every answer for the lease.                                                                                                                                                                                     |
| `github`      | `{ "token", "expiresAt" }`: a GitHub App token that reads this repository's contents alone, to clone it. Chopin mints it for GitHub's number of the repository whose node ID the lease names, never by its name alone. Keep it on the host: never write it into the image, the guest, or the base. Chopin revokes it when the builder is spent. |
| `os`          | `linux` or `windows`.                                                                                                                                                                                                                                                                                                                           |
| `image`       | The pool image the base is for, as the machine's `image:` label names it.                                                                                                                                                                                                                                                                       |
| `expiresAt`   | When the builder lease ends, in ISO 8601 UTC.                                                                                                                                                                                                                                                                                                   |
| `expiresInMs` | How long the builder lease has left as Chopin answers, in milliseconds, by the clock of Chopin's database. Time the build from when the answer arrives plus this, not from `expiresAt` against the machine's own clock, so a machine whose clock differs from Chopin's keeps its whole lease.                                                   |
| `store`       | `{ "url", "host", "credential" }`: the base's prefix in the store, `REPOSITORY_ID/_bases/BASE_ID/`, where `REPOSITORY_ID` is the repository's node ID and `BASE_ID` the base's, and a credential that reads, creates, and writes there alone.                                                                                                   |

The signed `builder-lease` holds these fields, besides `purpose` and `expiresAt`:

| Field         | Value                                              |
| ------------- | -------------------------------------------------- |
| `helperKeyId` | The key ID of the machine's registered helper key. |
| `leaseId`     | The builder lease's ID.                            |
| `baseId`      | The base's ID.                                     |
| `repository`  | The repository's GitHub node ID.                   |
| `os`          | `linux` or `windows`.                              |
| `environment` | The pool image the base is for.                    |

#### The report

Report a base after its files are in the store under the job's prefix. The report holds these fields:

- `lease`: the builder lease's ID.
- `attestation`: the helper's signed object for the purpose `base`, signed with the machine's registered helper key. It holds exactly `repository`, `os`, `environment`, and `baseId`, as the builder lease names them; `digest`, the image's SHA-256 digest in 64 lowercase hexadecimal characters; and `position`, which of the lease's checkpoints it is: `1` for the clean clone before setup, `2` for the copy after setup. The helper counts the checkpoints itself. When the builder's disk was made from a guest base, it also holds `guestBase`: that guest base's pool image digest, in 64 lowercase hexadecimal characters. A Windows base's attestation always holds it; a Linux base made in place has none.
- `setup`: `{ "ok": true }` when the repository's setup succeeded, reported with position `2`. Otherwise one of these, reported with position `1`:
  - `{ "ok": false, "step", "exitCode" }`, where `step` is the number of the setup step that failed, 1 to 100, and `exitCode` is its exit code, 1 to 255.
  - `{ "ok": false, "timedOut": true }`, when the setup didn't finish in time.

  Chopin takes no words from the machine for people's Chat.
- `contentId`: the id the snapshot engine gave the published base, `base-` and 32 lowercase hexadecimal characters.
- `rawSha256` and `compactSha256`: the SHA-256 of the published base's image and of its compact form, each in 64 lowercase hexadecimal characters.

The `200` answer is `{ "base": { "id", "kind", "contentId", "rawSha256", "compactSha256" } }`, as Chopin recorded the base. The same report sent again after Chopin recorded the base gets the same answer, so a connector can retry a report whose answer it didn't receive. A report that differs from the recorded one, including in its attested `guestBase`, gets `409 run-unknown`.

Report `{ "lease", "failed": true }` when the build made no base, for example when the helper refused to create its image. When the helper refused the base as too large to check, include `"reason": "too-large"`. Chopin accepts only the literal `"too-large"` for `reason`, never words from the machine. An older server that doesn't recognize `reason` answers `400 invalid-request`; the connector then sends `{ "lease", "failed": true }` once without `reason` so the build ends without waiting for lease expiry, and the server and connector can deploy in either order.

### What Chopin records

Chopin records a base only when all of these hold:

- The machine still holds the builder lease: it hasn't expired, and the machine isn't lost, revoked, or spent.
- The report comes with the machine's current token.
- The attestation verifies with that machine's own registered helper key, and names exactly what the lease builds.
- The report's `setup` agrees with the attestation's `position`.
- A Windows base's attestation names its `guestBase`, and any `guestBase` is 64 lowercase hexadecimal characters.
- The snapshot engine's descriptor of the base, `bases/CONTENT_ID.json` under the base's prefix, where `CONTENT_ID` is the report's `contentId`, says what the report says. Chopin reads it with its own identity and checks all of these:
  - `baseId` is `contentId`, which the engine derives from `imageFormat` and `rawSha256`.
  - `rawSha256` and `compactSha256` are the report's.
  - `compactKey` is the compact image's content address, `data/sha256/` and the first two characters of `compactSha256`, then all of it.
  - `os`, `repoUrl`, and `head` name the lease's OS, repository, and commit.
  - The compact image is in the store at `compactKey`, with exactly `compactBytes` bytes.

  When the descriptor or the compact image isn't there yet, Chopin answers `409 base-missing`. When either disagrees with the report or the lease, Chopin answers `403 attestation-invalid` and records nothing.

Chopin can't compute the helper's `digest` itself: the helper computes it from the image's blocks, and Chopin never holds the image. A machine that uses the base gets a record that Chopin signs from the attested `digest` alone. Its helper checks the downloaded image against that record before it makes any image from it. So an image published in place of the attested one is never used.

Chopin keeps the attested `guestBase` with the base, unchanged. Every record Chopin signs to attach a disk made from the base carries it, for each of its generations; see [Records a helper uses to restore files](pool-signed-objects.md#records-a-helper-uses-to-restore-files).

Chopin records one base per builder lease, even when two server slots receive the same report. A base is never changed or deleted after Chopin records it. After Chopin records the base, or the connector reports a failed build, the builder is spent.

### Refusals

Each refusal names its reason in `error`:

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
