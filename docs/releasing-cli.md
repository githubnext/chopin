# Releasing the chopin CLI

The `chopin` CLI (`apps/connector`) compiles into five standalone executables (`linux-x64`, `linux-arm64`, `darwin-x64`, `darwin-arm64`, `windows-x64`); pool VMs run `chopin-linux-x64` and `chopin-windows-x64.exe`. Pushing a `cli-v<version>` tag triggers [`.github/workflows/release-cli.yml`](../.github/workflows/release-cli.yml), which builds `apps/session-helper` (bundled into `chopin-windows-x64.exe`), compiles all binaries, scans Windows binaries with Microsoft Defender, generates SBOMs, waits for human approval, and publishes the GitHub release with `checksums.txt`, `install.sh`, and `install.ps1`.

For pool VM image setup and CLI usage, see [Hosted runner pool and `chopin` CLI](chopin-cli.md).

## One-time environment setup

Publishing requires a protected GitHub Actions environment named `chopin-cli-release`. The workflow's `preflight` job blocks the release unless:

- `chopin-cli-release` exists;
- at least one required reviewer is configured;
- **Deployment branches and tags** allows only the tag pattern `cli-v*`.

A repository administrator creates it once via **Settings > Environments** or `gh api`:

```sh
# 1. Look up reviewer IDs:
gh api users/<login> --jq .id
gh api orgs/githubnext/teams/<team-slug> --jq .id

# 2. Create protected environment (use "Team" for a team):
gh api --method PUT repos/githubnext/chopin/environments/chopin-cli-release --input - <<'EOF'
{
  "reviewers": [{ "type": "User", "id": <reviewer-id> }],
  "deployment_branch_policy": { "protected_branches": false, "custom_branch_policies": true }
}
EOF

# 3. Restrict deployments to cli-v* tags:
gh api --method POST repos/githubnext/chopin/environments/chopin-cli-release/deployment-branch-policies \
  -f name='cli-v*' -f type=tag
```

## Protocol compatibility

When a connector change breaks compatibility with deployed servers, bump `CONNECTOR_PROTOCOL` in `apps/connector/src/version.ts` and update `CONNECTOR_PROTOCOLS` in `apps/server/src/experiments/routes.ts` (currently `{ min: 2, max: 8 }`, while sandbox enforcement requires protocol `>= 8` for pool work). A server rejects incompatible connectors and tells operators which `chopin` release to bake into the pool VM image.

A running server advertises the version in `apps/connector/package.json` (unless `CONNECTOR_VERSION` overrides it) on `/api/connector/version`. Publish the CLI release before deploying a server whose `package.json` points to it, or pin `CONNECTOR_VERSION` to an already-published release.

## Cut a release

1. Update `version` in `apps/connector/package.json` and merge to `main` (tag mismatches fail immediately).
2. Optional dry run: trigger **release-cli** manually from GitHub **Actions** with that version to build all binaries and run the Defender scan without publishing.
3. Tag and push the merged commit:

   ```sh
   git tag cli-v0.2.0 <commit>
   git push origin cli-v0.2.0
   ```

4. The workflow builds the five binaries, creates `checksums.txt`, scans `chopin-windows-x64.exe` and the bundled Windows helper binaries with Microsoft Defender (any detection fails the run), and uploads SPDX/CycloneDX SBOMs as `chopin-cli-sbom`.
5. `preflight` checks `chopin-cli-release` rules; `publish` pauses for human approval.
6. After approval, `publish` verifies checksums, attaches GitHub build provenance attestations, and publishes `cli-v0.2.0` (marked latest). Verify any downloaded binary with:

   ```sh
   gh attestation verify chopin-linux-x64 -R githubnext/chopin
   ```

If a run fails before release creation, delete the tag (`git push origin :refs/tags/cli-v0.2.0`), fix, and re-tag (or bump version). Never replace assets on an already-published release. Binaries are unsigned/unnotarized; `curl`/`irm` downloads avoid browser quarantine marks.
