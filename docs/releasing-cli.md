# Release the chopin CLI

This guide shows maintainers how to configure the release environment and publish a new `chopin` CLI release. For pool VM image setup and CLI usage, see [Hosted runner pool and `chopin` CLI](chopin-cli.md).

The `chopin` CLI (`apps/connector`) compiles into five standalone executables: `chopin-linux-x64`, `chopin-linux-arm64`, `chopin-darwin-x64`, `chopin-darwin-arm64`, and `chopin-windows-x64.exe`. Pool VMs run `chopin-linux-x64` and `chopin-windows-x64.exe`. Pushing a `cli-vVERSION` tag triggers [`.github/workflows/release-cli.yml`](../.github/workflows/release-cli.yml), which builds `apps/session-helper` (bundled into `chopin-windows-x64.exe`), `apps/standby-purge` and `apps/guest-bridge`, compiles all five binaries, scans the Windows binaries with Microsoft Defender, generates Software Bills of Materials (SBOMs), waits for human approval, and publishes the GitHub release with `chopin-standby-purge-windows-x64.exe`, `chopin-guest-tools-linux-x64.tar.gz`, `chopin-guest-tools-windows-x64.zip`, `checksums.txt`, `install.sh`, and `install.ps1`. `chopin-standby-purge-windows-x64.exe` isn't a CLI: it's a program for a Windows guest, to run just before a host saves the guest's memory (see [its README](../apps/standby-purge/README.md)). `chopin-guest-tools-linux-x64.tar.gz` is what a Linux guest machine's read-only tools disk holds, built from the release's commit: Node.js at the version chopin pins, the guest's launcher, Atomic at the version chopin's agents pin, and a `manifest.json` that lists every file with its SHA-256. A pool image build unpacks it onto the tools disk (see [Guest protocol](sessions/guest-protocol.md)). Before it publishes, the workflow runs the launcher's `--self-check` and imports Atomic's `runBlueprintBuild` on the archive's own Node. Atomic and its packages install from `apps/connector/guest/tools/package-lock.json`, so a release gets exactly the versions and integrity hashes that lock names. When the `atomic` agent's pinned version changes, set the same version in `apps/connector/guest/tools/package.json` and refresh the lock from that folder with `npm install --package-lock-only --ignore-scripts --os=linux --cpu=x64 --libc=glibc`. A test fails while the two disagree.

`chopin-guest-tools-windows-x64.zip` is what a Windows guest machine's FAT32 tools disk holds at its root: `chopin.exe` (the release's `chopin-windows-x64.exe`, which a Windows guest runs as `chopin.exe windows setup --for LOCAL_USER`), `chopin-standby-purge.exe`, `guest\windows\chopin-guest-launcher.exe` (the guest's launcher, compiled for Windows from the release's commit), `guest\windows\chopin-guest-bridge.exe` (the guest's bridge from the host's vsock to its launcher, built from `apps/guest-bridge`), `guest\windows\guest-setup.ps1` (what sets the guest up for its pool user at each cold boot and installs that launcher and bridge, from `apps/connector/guest/windows`), `node\` (Node.js for Windows at the version chopin pins), and a `manifest.json` that lists every file with its SHA-256 and names the commit it was built from (`commit`). It has no links, as a FAT32 disk holds none, and it zips the same files to the same bytes. Before it publishes, the workflow checks that the archive's `chopin.exe`, `chopin-standby-purge.exe`, `chopin-guest-bridge.exe` and `guest-setup.ps1` are this release's own, by their SHA-256 in the manifest and in the archive, that the manifest lists the launcher's own SHA-256 and the launcher is a Windows program, that it holds `node\node.exe`, and that its manifest names the release's commit. The Microsoft Defender scan then scans every program in the archive as it scans the release's own Windows binaries. Node.js is pinned by the SHA-256 of nodejs.org's own archive. The Windows programs compiled with Bun, `chopin-windows-x64.exe` and the guest's launcher, run on Bun's Windows runtime as the build pins it in `apps/connector/scripts/bun-runtimes.ts`: Bun's own release archive for the version the workflow compiles with (`BUN_VERSION`), checked against its SHA-256 before it's unpacked and passed to `bun build --compile`, never the runtime Bun would fetch by itself. The archive holds no MXC: a pool image build adds MXC to a Windows guest's tools disk at the version chopin pins at the release's commit, so this public release carries only Chopin's own programs and Node.js.

## Set up the release environment

Publishing requires a protected GitHub Actions environment named `chopin-cli-release`. The workflow's `preflight` job blocks the release unless all of these conditions hold:

- The `chopin-cli-release` environment exists.
- At least one required reviewer is configured.
- **Deployment branches and tags** allows only the tag pattern `cli-v*`.

### Before you begin

You need the following:

- Repository administrator access on `githubnext/chopin`.
- GitHub CLI (`gh`) signed in with administrator permissions.

### Create the environment once

Configure `chopin-cli-release` through **Settings > Environments** in GitHub, or run these commands:

1. Look up the numeric user or team ID of each reviewer:

   ```bash
   gh api users/GITHUB_LOGIN --jq .id
   gh api orgs/githubnext/teams/TEAM_SLUG --jq .id
   ```

   Replace `GITHUB_LOGIN` or `TEAM_SLUG` with the reviewer's login or team slug.
2. Create the protected environment (set `"type"` to `"Team"` for a team reviewer):

   ```bash
   gh api --method PUT repos/githubnext/chopin/environments/chopin-cli-release --input - <<'EOF'
   {
     "reviewers": [{ "type": "User", "id": REVIEWER_ID }],
     "deployment_branch_policy": { "protected_branches": false, "custom_branch_policies": true }
   }
   EOF
   ```

   Replace `REVIEWER_ID` with the numeric ID from step 1.
3. Restrict deployments to `cli-v*` tags:

   ```bash
   gh api --method POST repos/githubnext/chopin/environments/chopin-cli-release/deployment-branch-policies \
     -f name='cli-v*' -f type=tag
   ```

## Check protocol compatibility

When a connector change breaks compatibility with deployed servers, bump `CONNECTOR_PROTOCOL` in `apps/connector/src/version.ts` and update `CONNECTOR_PROTOCOLS` in `apps/server/src/experiments/routes.ts` (`{ min: 2, max: 8 }`, while sandbox enforcement requires protocol `>= 8` for pool work). Servers reject incompatible connectors and report which `chopin` release to bake into the pool VM image.

A running server advertises the version in `apps/connector/package.json` on `/api/connector/version` unless `CONNECTOR_VERSION` overrides it. Publish the CLI release before deploying a server whose `package.json` points to that version, or pin `CONNECTOR_VERSION` to an already-published release.

## Cut a release

Tagging a merged commit on `main` builds all five binaries, runs the Defender scan, and waits for reviewer approval before publishing the GitHub release.

### Before you begin

You need the following:

- Write and tag-push access to `githubnext/chopin`.
- A required reviewer available to approve the `chopin-cli-release` deployment.

### Tag and publish

1. Update `version` in `apps/connector/package.json` and merge the change to `main`. Tag mismatches fail the workflow immediately.
2. Optional: Run a dry run by dispatching **release-cli** manually from GitHub **Actions** with that version to build all five binaries and run the Defender scan without publishing.
3. Tag and push the merged commit:

   ```bash
   git tag cli-vVERSION COMMIT_SHA
   git push origin cli-vVERSION
   ```

   Replace the following:
   - `VERSION`: the version string in `apps/connector/package.json`, for example `0.2.0`.
   - `COMMIT_SHA`: the merged commit on `main`.
4. Wait for the workflow to build all five binaries, generate `checksums.txt`, scan `chopin-windows-x64.exe`, its bundled helper binaries, and `chopin-standby-purge-windows-x64.exe` with Microsoft Defender (any detection fails the run), and upload SPDX and CycloneDX SBOMs as `chopin-cli-sbom`.
5. Wait for `preflight` to pass and have a required reviewer approve the `publish` job in GitHub **Actions**.
6. Wait for `publish` to run `sha256sum --check --strict checksums.txt`, attest build provenance, and create the `cli-vVERSION` release with `--latest`, then confirm the release by verifying the attestation of a downloaded binary:

   ```bash
   gh attestation verify chopin-linux-x64 -R githubnext/chopin
   ```

   The command prints `Verification succeeded!`.

If a run fails before creating the GitHub release, delete the tag (`git push origin :refs/tags/cli-vVERSION`), fix the failure, and re-tag or bump the version. Never replace assets on an already-published release. Released binaries aren't code-signed or notarized; downloading them with `curl` or `irm` avoids browser quarantine marks.
