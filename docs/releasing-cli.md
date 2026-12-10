# Release the chopin CLI

This guide shows maintainers how to configure the release environment, and how to publish a release of the `chopin` CLI. For the setup of pool VM images and the use of the CLI, see [Hosted runner pool and `chopin` CLI](chopin-cli.md).

## Release artifacts

A push of a `cli-vVERSION` tag starts [`.github/workflows/release-cli.yml`](../.github/workflows/release-cli.yml). The workflow has these jobs:

- `session-helper` and `build` build all binaries and guest-tools archives. `build` runs after `session-helper`.
- After `build`, two jobs run in parallel. `defender` scans each Windows binary with Microsoft Defender, and `sbom` makes Software Bills of Materials (SBOMs).
- `preflight` checks the release environment. It does not depend on the other jobs.
- `publish` needs `build`, `defender`, `sbom`, and `preflight`, and the approval of a reviewer. It publishes the GitHub release.

The following table lists the published release assets:

| Asset                                        | Contents and purpose                                                                                                                                         |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `chopin-linux-x64`, `chopin-linux-arm64`     | Standalone Linux `chopin` CLI binaries (pool VMs run `chopin-linux-x64`).                                                                                    |
| `chopin-darwin-x64`, `chopin-darwin-arm64`   | Standalone macOS `chopin` CLI binaries.                                                                                                                      |
| `chopin-windows-x64.exe`                     | The standalone Windows `chopin` CLI binary, with the bundled `apps/session-helper` programs (`chopin-session-helper.exe`, `chopin-checkout-projection.exe`). |
| `chopin-standby-purge-windows-x64.exe`       | A Windows guest utility that runs before host memory snapshots. It is not a CLI. See the [standby-purge README](../apps/standby-purge/README.md).            |
| `chopin-guest-tools-linux-x64.tar.gz`        | The read-only tools disk archive for Linux guest VMs (see [Linux guest tools](#linux-guest-tools)).                                                          |
| `chopin-guest-tools-windows-x64.zip`         | The FAT32 tools disk archive for Windows guest VMs (see [Windows guest tools](#windows-guest-tools)).                                                        |
| `checksums.txt`, `install.sh`, `install.ps1` | SHA-256 checksums for the release assets, and the installer scripts for Linux/macOS and Windows.                                                             |

### Linux guest tools

`chopin-guest-tools-linux-x64.tar.gz` holds the files that a pool image build unpacks onto the read-only tools disk of a Linux guest (see [Guest protocol](sessions/guest-protocol.md)). These rules apply:

- The archive holds a pinned Node.js, the guest launcher built from the tagged commit, and a pinned Atomic. It also holds a `manifest.json` that lists the SHA-256 of each file.
- **Checks before the publish:** The workflow runs the `--self-check` of the launcher. It verifies that Atomic exports `runBlueprintBuild`, on the own Node.js binary of the archive.
- **Keep the lockfile of Atomic in sync:** Atomic installs from `apps/connector/guest/tools/package-lock.json`, so that releases get pinned versions and integrity hashes. When the pinned version of the `atomic` agent changes, update `apps/connector/guest/tools/package.json`. Then refresh the lockfile from that directory. A test fails if the two do not agree.

  ```bash
  npm install --package-lock-only --ignore-scripts \
    --os=linux --cpu=x64 --libc=glibc
  ```

### Windows guest tools

`chopin-guest-tools-windows-x64.zip` holds the files that go to the root of the FAT32 tools disk of a Windows guest. It has no symlinks, and its zip output is deterministic. It holds these items:

- `chopin.exe` (the `chopin-windows-x64.exe` of this release, which runs in the guest as `chopin.exe windows setup --for LOCAL_USER`), and `chopin-standby-purge.exe`.
- `guest\windows\chopin-guest-launcher.exe` (the guest launcher compiled for Windows), `guest\windows\chopin-guest-bridge.exe` (the vsock bridge from `apps/guest-bridge`), and `guest\windows\guest-setup.ps1` (from `apps/connector/guest/windows`).
- `node\` (Windows Node.js, pinned by the archive SHA-256 of nodejs.org), and `manifest.json` (the SHA-256 of each file, and the tagged `commit`).

These rules apply to the archive:

- **No MXC in the public archive:** Pool image builds add MXC to the Windows tools disk separately, at the pinned version of the commit. As a result, the public release carries only Chopin programs and Node.js.
- **Checks before the publish:** The workflow does these checks:
  - It verifies four files against their release-build inputs and the SHA-256 values in `manifest.json`: `chopin.exe`, `chopin-standby-purge.exe`, `guest\windows\chopin-guest-bridge.exe`, and `guest\windows\guest-setup.ps1`.
  - It makes sure that `guest\windows\chopin-guest-launcher.exe` matches its SHA-256 in `manifest.json`, and is a Windows (`MZ`) executable.
  - It verifies that `node\node.exe` exists, and that the `commit` of `manifest.json` matches the tagged commit.
  - It scans each `.exe` in the archive with Microsoft Defender.
- **Runtime pinning:** Windows binaries compiled with Bun (`chopin-windows-x64.exe` and `chopin-guest-launcher.exe`) compile against the Bun Windows runtime pinned in `apps/connector/scripts/bun-runtimes.ts` (`BUN_VERSION`), verified by SHA-256. They never use a downloaded runtime that is not verified.

<a id="set-up-the-release-environment"></a>

## Prepare the release environment

A publish needs a protected GitHub Actions environment named `chopin-cli-release`. The `preflight` job of the workflow blocks the release unless all these conditions are true:

- The `chopin-cli-release` environment exists.
- At least one required reviewer is configured.
- **Deployment branches and tags** allows only the tag pattern `cli-v*`.
- An active tag ruleset on `refs/tags/cli-v*`, with no exclusions, blocks moving and deleting the tags. Then a tag cannot point at another commit after a reviewer approves its release.
- The tagged commit is on `main`.

The read-only token of `preflight` cannot see who may bypass a ruleset, so the workflow does not check the bypass list. A repository administrator checks it in **Settings > Rules > Rulesets** instead. The list must stay empty.

### Before you begin

Make sure that you have these items:

- Repository administrator access on `githubnext/chopin`.
- The GitHub CLI (`gh`), signed in with administrator permissions.

### Create the environment

Configure `chopin-cli-release` through **Settings > Environments** in GitHub, or run these commands one time:

1. Find the numeric user ID or team ID of each reviewer:

   ```bash
   gh api users/GITHUB_LOGIN --jq .id
   gh api orgs/githubnext/teams/TEAM_SLUG --jq .id
   ```

   Replace `GITHUB_LOGIN` or `TEAM_SLUG` with the login or the team slug of the reviewer.

2. Create the protected environment. For a team reviewer, set `"type"` to `"Team"`.

   ```bash
   gh api --method PUT \
     repos/githubnext/chopin/environments/chopin-cli-release \
     --input - <<'EOF'
   {
     "reviewers": [{ "type": "User", "id": REVIEWER_ID }],
     "deployment_branch_policy": {
       "protected_branches": false,
       "custom_branch_policies": true
     }
   }
   EOF
   ```

   Replace `REVIEWER_ID` with the numeric ID from step 1.

3. Restrict deployments to `cli-v*` tags:

   ```bash
   gh api --method POST \
     repos/githubnext/chopin/environments/chopin-cli-release/deployment-branch-policies \
     -f name='cli-v*' -f type=tag
   ```

4. Keep `cli-v*` tags from being moved or deleted:

   ```bash
   gh api --method POST repos/githubnext/chopin/rulesets --input - <<'EOF'
   {
     "name": "Protect release tags",
     "target": "tag",
     "enforcement": "active",
     "conditions": { "ref_name": { "include": ["refs/tags/cli-v*"], "exclude": [] } },
     "rules": [{ "type": "deletion" }, { "type": "update" }, { "type": "non_fast_forward" }],
     "bypass_actors": []
   }
   EOF
   ```

## Check protocol compatibility

When a connector change breaks compatibility with deployed servers, do these steps:

1. Increase `CONNECTOR_PROTOCOL` in `apps/connector/src/version.ts` (set to `10`).
2. Update `CONNECTOR_PROTOCOLS` in `apps/server/src/experiments/routes.ts` (`{ min: 2, max: 10 }`). The sandbox enforcement needs protocol `>= 8` for pool work.

Servers refuse connectors that are not compatible, and report which `chopin` release to put into the pool VM image.

A running server advertises the version in `apps/connector/package.json` on `/api/connector/version`, unless `CONNECTOR_VERSION` replaces it. Publish the CLI release before you deploy a server whose `package.json` points to that version. Or, pin `CONNECTOR_VERSION` to a release that is already published.

## Cut a release

A tag on a merged commit on `main` builds all five binaries and runs the Defender scan. Then it waits for the approval of a reviewer before it publishes the GitHub release.

### Before you begin

Make sure that you have these items:

- Write access and tag-push access to `githubnext/chopin`.
- A required reviewer who can approve the `chopin-cli-release` deployment.

### Tag and publish

1. Update `version` in `apps/connector/package.json`, and merge the change to `main`. The version check runs at the start of `build`, after `session-helper`. A tag that does not match makes `build` fail before it builds the CLI assets.
2. Optional: Do a dry run. From GitHub **Actions**, start **release-cli** manually with that version. It builds all assets and runs the Defender scan, and does not publish.
3. Tag and push the merged commit:

   ```bash
   git tag cli-vVERSION COMMIT_SHA
   git push origin cli-vVERSION
   ```

   Replace the following:
   - `VERSION`: The version string in `apps/connector/package.json`, for example `0.2.0`.
   - `COMMIT_SHA`: The merged commit on `main`.
4. Wait for the workflow to do these steps:
   - Build all assets, and make `checksums.txt`.
   - Scan all Windows executables with Microsoft Defender: `chopin-windows-x64.exe`, its bundled helper programs, `chopin-standby-purge-windows-x64.exe`, and each `.exe` in `chopin-guest-tools-windows-x64.zip`. Any detection makes the run fail.
   - Upload SPDX and CycloneDX SBOMs as `chopin-cli-sbom`.
5. Wait for `preflight` to pass. Then let a required reviewer approve the `publish` job in GitHub **Actions**.
6. Wait for `publish` to do these steps:
   - Run `sha256sum --check --strict checksums.txt`.
   - Attest the build provenance for all five CLI binaries, `chopin-standby-purge-windows-x64.exe`, and both guest-tools archives.
   - Create the `cli-vVERSION` release with `--latest`.
7. To confirm the release, verify the attestation of a downloaded binary:

   ```bash
   gh attestation verify chopin-linux-x64 -R githubnext/chopin
   ```

   The command prints `Verification succeeded!`.

These rules apply to failures and assets:

- If a run fails before it creates the GitHub release, delete the tag (`git push origin :refs/tags/cli-vVERSION`). Correct the failure, and tag again or increase the version.
- Never replace assets on a release that is already published.
- Released binaries are not code-signed or notarized. A download with `curl` or `irm` does not get the quarantine marks of a browser.

<a id="whats-next"></a>

## Next steps

- To stage and operate pool VMs with the new release, see [Hosted runner pool and `chopin` CLI](chopin-cli.md).
- To learn how guest tools disks boot in pool VMs, see [Guest protocol](sessions/guest-protocol.md).
