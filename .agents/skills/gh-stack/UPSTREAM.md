# Upstream source

This skill and its references come from [github/gh-stack at v0.3.0](https://github.com/github/gh-stack/tree/v0.3.0/skills/gh-stack), commit `2a49e6751238633db504655d8a8eba3e433e827d`. The skill's own version field is separate from the extension version.

Chopin keeps one local correction in [Merge instructions](SKILL.md#merging): a number passed to `gh stack merge` selects a stack before it selects a pull request. See [`resolveMergeStack`](https://github.com/github/gh-stack/blob/2a49e6751238633db504655d8a8eba3e433e827d/cmd/merge.go#L207-L243). Follow [upstream issue #657](https://github.com/github/gh-stack/issues/657) and drop this correction when the upstream skill documents that order.
