# Release the chopin CLI

This guide shows maintainers how to configure the release environment and publish a `chopin` CLI release. For pool VM image setup and CLI usage, see [Hosted runner pool and `chopin` CLI](chopin-cli.md).

## Release artifacts

Pushing a `cli-vVERSION` tag triggers [`.github/workflows/release-cli.yml`](../.github/workflows/release-cli.yml), which builds all binaries and guest-tools archives, scans every Windows binary with Microsoft Defender, generates Software Bills of Materials (SBOMs), waits for human approval, and publishes the GitHub release.

The following table lists the published release assets:

| Asset                                        | Contents and purpose                                                                                                                                |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `chopin-linux-x64`, `chopin-linux-arm64`     | Standalone Linux `chopin` CLI binaries (pool VMs run `chopin-linux-x64`).                                                                           |
| `chopin-darwin-x64`, `chopin-darwin-arm64`   | Standalone macOS `chopin` CLI binaries.                                                                                                             |
| `chopin-windows-x64.exe`                     | Standalone Windows `chopin` CLI binary with bundled `apps/session-helper` programs (`chopin-session-helper.exe`, `chopin-checkout-projection.exe`). |
| `chopin-standby-purge-windows-x64.exe`       | Windows guest utility run before host memory snapshots (not a CLI; see [standby-purge README](../apps/standby-purge/README.md)).                    |
| `chopin-guest-tools-linux-x64.tar.gz`        | Read-only tools disk archive for Linux guest VMs (see [Linux guest tools](#linux-guest-tools)).                                                     |
| `chopin-guest-tools-windows-x64.zip`         | FAT32 tools disk archive for Windows guest VMs (see [Windows guest tools](#windows-guest-tools)).                                                   |
| `checksums.txt`, `install.sh`, `install.ps1` | SHA-256 checksums for release assets and installer scripts for Linux/macOS and Windows.                                                             |

### Linux guest tools

`chopin-guest-tools-linux-x64.tar.gz` holds the files a pool image build unpacks onto a Linux guest's read-only tools disk (see [Guest protocol](sessions/guest-protocol.md)):

- Pinned Node.js, the guest launcher built from the tagged commit, pinned Atomic, and a `manifest.json` listing each file's SHA-256.
- **Pre-publish checks:** The workflow runs the launcher's `--self-check` and verifies that Atomic exports `runBlueprintBuild` on the archive's own Node.js binary.
- **Keeping Atomic's lockfile in sync:** Atomic installs from `apps/connector/guest/tools/package-lock.json` so releases get pinned versions and integrity hashes. Whenever the `atomic` agent's pinned version changes, update `apps/connector/guest/tools/package.json` and refresh the lockfile from that directory (a test fails if the two disagree):

  ```bash
  npm install --package-lock-only --ignore-scripts \
    --os=linux --cpu=x64 --libc=glibc
  ```

### Windows guest tools

`chopin-guest-tools-windows-x64.zip` holds the files placed at the root of a Windows guest's FAT32 tools disk (with no symlinks and deterministic zip output):

- `chopin.exe` (this release's `chopin-windows-x64.exe`, run inside the guest as `chopin.exe windows setup --for LOCAL_USER`) and `chopin-standby-purge.exe`.
- `guest\windows\chopin-guest-launcher.exe` (guest launcher compiled for Windows), `guest\windows\chopin-guest-bridge.exe` (vsock bridge from `apps/guest-bridge`), and `guest\windows\guest-setup.ps1` (from `apps/connector/guest/windows`).
- `node\` (Windows Node.js pinned by nodejs.org's archive SHA-256) and `manifest.json` (each file's SHA-256 plus the tagged `commit`).
- **No MXC in the public archive:** Pool image builds add MXC to the Windows tools disk separately at the commit's pinned version so the public release carries only Chopin programs and Node.js.
- **Pre-publish checks and runtime pinning:** The workflow verifies four files (`chopin.exe`, `chopin-standby-purge.exe`, `guest\windows\chopin-guest-bridge.exe`, and `guest\windows\guest-setup.ps1`) against both their release-build inputs and `manifest.json` SHA-256s, confirms `guest\windows\chopin-guest-launcher.exe` matches its `manifest.json` SHA-256 and is a Windows (`MZ`) executable, verifies `node\node.exe` exists and `manifest.json`'s `commit` matches the tagged commit, and scans every `.exe` in the archive with Microsoft Defender. Bun-compiled Windows binaries (`chopin-windows-x64.exe` and `chopin-guest-launcher.exe`) compile against the SHA-256-verified Bun Windows runtime pinned in `apps/connector/scripts/bun-runtimes.ts` (`BUN_VERSION`), never an unverified downloaded runtime.

## Set up the release environment

Publishing requires a protected GitHub Actions environment named `chopin-cli-release`. The workflow's `preflight` job blocks the release unless all of these conditions hold:

- The `chopin-cli-release` environment exists.
- At least one required reviewer is configured.
- **Deployment branches and tags** allows only the tag pattern `cli-v*`.

### Before you begin

You need the following:

- Repository administrator access on `githubnext/chopin`.
- GitHub CLI (`gh`) signed in with administrator permissions.

### Create the environment

Configure `chopin-cli-release` through **Settings > Environments** in GitHub, or run these commands once:

1. Look up the numeric user or team ID of each reviewer:

   ```bash
   gh api users/GITHUB_LOGIN --jq .id
   gh api orgs/githubnext/teams/TEAM_SLUG --jq .id
   ```

   Replace `GITHUB_LOGIN` or `TEAM_SLUG` with the reviewer's login or team slug.

2. Create the protected environment (set `"type"` to `"Team"` for a team reviewer):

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

## Check protocol compatibility

When a connector change breaks compatibility with deployed servers, bump `CONNECTOR_PROTOCOL` in `apps/connector/src/version.ts` (set to `9`) and update `CONNECTOR_PROTOCOLS` in `apps/server/src/experiments/routes.ts` (`{ min: 2, max: 9 }`, while sandbox enforcement requires protocol `>= 8` for pool work). Servers reject incompatible connectors and report which `chopin` release to bake into the pool VM image.

A running server advertises the version in `apps/connector/package.json` on `/api/connector/version` unless `CONNECTOR_VERSION` overrides it. Publish the CLI release before deploying a server whose `package.json` points to that version, or pin `CONNECTOR_VERSION` to an already-published release.

## Cut a release

Tagging a merged commit on `main` builds all five binaries, runs the Defender scan, and waits for reviewer approval before publishing the GitHub release.

### Before you begin

You need the following:

- Write and tag-push access to `githubnext/chopin`.
- A required reviewer available to approve the `chopin-cli-release` deployment.

### Tag and publish

1. Update `version` in `apps/connector/package.json` and merge the change to `main`. Tag mismatches fail the workflow immediately.
2. Optional: Run a dry run by dispatching **release-cli** manually from GitHub **Actions** with that version to build all assets and run the Defender scan without publishing.
3. Tag and push the merged commit:

   ```bash
   git tag cli-vVERSION COMMIT_SHA
   git push origin cli-vVERSION
   ```

   Replace the following:
   - `VERSION`: The version string in `apps/connector/package.json`, for example `0.2.0`.
   - `COMMIT_SHA`: The merged commit on `main`.
4. Wait for the workflow to build all assets, generate `checksums.txt`, scan all Windows executables (`chopin-windows-x64.exe`, its bundled helper programs, `chopin-standby-purge-windows-x64.exe`, and every `.exe` inside `chopin-guest-tools-windows-x64.zip`) with Microsoft Defender (any detection fails the run), and upload SPDX and CycloneDX SBOMs as `chopin-cli-sbom`.
5. Wait for `preflight` to pass and have a required reviewer approve the `publish` job in GitHub **Actions**.
6. Wait for `publish` to run `sha256sum --check --strict checksums.txt`, attest build provenance for all five CLI binaries, `chopin-standby-purge-windows-x64.exe`, and both guest-tools archives, and create the `cli-vVERSION` release with `--latest`. Confirm the release by verifying a downloaded binary's attestation:

   ```bash
   gh attestation verify chopin-linux-x64 -R githubnext/chopin
   ```

   The command prints `Verification succeeded!`.

If a run fails before creating the GitHub release, delete the tag (`git push origin :refs/tags/cli-vVERSION`), fix the failure, and re-tag or bump the version. Never replace assets on an already-published release. Released binaries aren't code-signed or notarized; downloading them with `curl` or `irm` avoids browser quarantine marks.

## What's next

- Stage and operate pool VMs with the new release using [Hosted runner pool and `chopin` CLI](chopin-cli.md).
- Read how guest tools disks boot inside pool VMs in [Guest protocol](sessions/guest-protocol.md).
