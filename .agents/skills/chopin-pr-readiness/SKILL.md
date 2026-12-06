---
name: chopin-pr-readiness
description: >
  Prepare Chopin pull requests with final-head verification, diagnose failing CI checks, and
  package clean review handoffs. Use this skill whenever preparing to open a Chopin PR, getting an
  existing PR ready to merge, running Chopin's full verification gate (`bun run ci`, `bun run
  types`, E2E, or Docker builds), fixing red CI jobs or design-contract hash failures, or rebasing
  a branch onto Chopin's `main`.
---

# Chopin PR readiness

Use this guide if you contribute to Chopin and need to verify, open, or hand off a pull request
(PR). Keep one writer responsible for each branch from implementation to handoff. See
[repository conventions](../../../AGENTS.md) for project commands and test guidance.

## Prepare and verify the branch

1. **Pin repository and commit identity.** Resolve the target repository from
   `git remote get-url origin` and pass `--repo` explicitly on GitHub CLI commands. Record the
   branch name, base commit, and `git rev-parse HEAD` so every verification result ties to a known
   revision.
2. **Keep history linear.** Fetch before checking whether the base branch moved and review the diff
   against the intended base to spot shared files or cross-PR dependencies. Chopin merges through
   a merge queue that rebases, so keep commits clean and linear; use `gh-stack` when managing a
   stack of dependent PRs.
3. **Audit changed documentation.** Audit changed docs, READMEs, skills, and command-line help, as
   well as the PR description. Check each page against
   [Local style](../../../AGENTS.md#local-style) and the audit checklist of the
   technical-documentation skill that Atomic bundles
   (`skill://technical-documentation/references/audit-checklist.md`). Fix every Blocking and High
   finding before handoff, and include the report's `Shippable` and score lines in the PR
   description.
4. **Run formatting, design checks, and type checks.** After code edits, run
   `bun run fix` and inspect its changes. Then run `bun run ci` and `bun run types` on
   the final source. Don't rely on standalone `dprint` or `oxlint` runs; `bun run ci` also checks
   Chopin's design contracts and token rules. Even a comment edit can invalidate a whole-file
   design-exception hash; review the affected data flow before renewing an exception rather than
   blindly updating its hash.
5. **Match tests to the behavior changed.**
   - Run targeted unit and domain tests with `bun test PATH...`. Replace `PATH` with the relevant
     test file or directory. To run several, give each path as a separate argument.
   - Use Chromium for end-to-end (E2E) tests (`bun run e2e` or focused Playwright specs) when changing focus,
     selection, layout, scrolling, or browser event ordering, because unit tests can't
     reproduce real paint and event timing. For shared controls or layout changes, include nearby
     keyboard, navigation, and responsive cases.
   - Before running E2E tests locally, check the ports in the
     [E2E port registry](../../../e2e/ports.ts) and coordinate shared databases. To move the suite
     to a free range, set `E2E_PORT_BASE` to the first port in that range. Stop only processes you
     started. Rebuild the client before setting `E2E_SKIP_BUILD=1`.
6. **Verify packaging on dependency or container edits.** Whenever changing workspaces,
   dependencies, lockfiles, or Docker files, build the production Docker image and exercise the
   changed runtime imports inside it. Local type and unit tests pass even when `Dockerfile` omits a
   workspace or native dependency.

## Diagnose failing checks

When a GitHub check fails, inspect the exact failing job and step along with its trace or browser
summary before pushing another commit:

1. **Classify the failure:** regression from this branch, stale test assertion, flaky test,
   packaging/build error, or runner infrastructure issue. Compare against the base branch, keeping
   in mind that a green base run does not rule out a flake.
2. **Reproduce narrowly first.** Run the single failing spec or command locally so you confirm the
   root cause instead of guessing through slow CI round trips.
3. **Fix cleanly.**
   - Synchronize browser tests on real observable UI state or events instead of arbitrary sleeps.
   - When an approved design changes, update only the assertions tied to the changed behavior and
     keep assertions protecting unchanged invariants.
   - Retry an infrastructure failure at most once after confirming an infra cause; repeated
     deterministic failures require a code or test fix. Report any unresolved failure by exact job
     and test name.

## Open and hand off the PR

Follow these checks when opening and handing off a PR:

- Track which commit SHA each local check ran against, and re-run affected checks after any edit or
  rebase. Batch small review fixes locally before pushing so you avoid churning the full CI suite.
- Open a standard PR with a clear description. For UI changes, capture and attach an inline visual
  screenshot when helpful. When deployed behavior needs live verification against a preview URL,
  use the `testing-pr-previews` skill.
- Watch **all required GitHub checks on the final head commit** (`gh pr checks --watch`), including
  browser and container jobs. Check Playwright retry counts even on green runs so hidden flakes are
  surfaced.
- When modifying CI reporting or workflows, download and inspect the uploaded artifact itself to
  confirm its contents, schema, and recorded commit SHA match the completed job.
- Respect the merge-approval boundary: keep the PR ready and green, and wait for explicit user
  authorization before merging unless the user already authorized merging.
- When you have approval to merge, use **Merge when ready**. To request it from the command line,
  run the following command without a merge method flag. The queue chooses the merge method and
  checks the changes against `main`. Confirm the PR lands; a failed check can remove it from the
  queue:

  ```bash
  gh pr merge PR_NUMBER --repo githubnext/chopin --auto \
    --match-head-commit HEAD_SHA
  ```

  Replace `PR_NUMBER` with the pull request number and `HEAD_SHA` with its verified head commit.

### Handoff template

For example, report the final head and checks as follows:

```text
PR: https://github.com/githubnext/chopin/pull/42
Final head: 8a2fa0a6fcb09478460cb3102f593b9d799653ad
Verified checks: bun run ci (passed); bun run types (passed)
Remaining checks: e2e (pending)
```
