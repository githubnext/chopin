# Adapted development discussions

This reference documents the seven adapted discussion files under `evals/datasets/v2/discussions/` for contributors using the offline v2 evaluation dataset. For the v2 loader and full dataset manifest, see [Development evaluation datasets](../../README.md).

These seven development cases summarize public GitHub issues, pull-request comments, and discussions. Each event is a paraphrase rather than the source comment text. `source.url` and each event's `url` identify the original, while IDs, actors, timestamps, reply relationships, and cutoff times retain the historical source structure. `visibleAt` records a later edited version's visibility where it differs from creation time; a cutoff includes events whose `visibleAt ?? createdAt` is at or before its `at` time.

The [GitHub Terms of Service](https://github.com/github/site-policy/blob/main/Policies/github-terms/github-terms-of-service.md) allow viewing and forking public content through GitHub, but don't clearly grant permission to republish every third-party issue or discussion comment in this repository. This dataset therefore contains attributed, source-grounded adaptations with input only—no evaluation labels or expected outputs. The original historical registry remains unchanged in [`../../registry.json`](../../registry.json).
