# Upstream source

This skill and its references come from [github/gh-stack at v0.3.0](https://github.com/github/gh-stack/tree/v0.3.0/skills/gh-stack), commit `2a49e6751238633db504655d8a8eba3e433e827d`. The skill's own version field is separate from the extension version.

Chopin keeps one local patch, in [Merge instructions](SKILL.md#merging) and the [`merge` notes](references/commands.md#merge) of Command details. It states that a number passed to `gh stack merge` selects a stack before it selects a pull request, limits all-or-nothing behavior to direct merges, and leaves the complete merge method flags in [Command details](references/commands.md). See [`resolveMergeStack`](https://github.com/github/gh-stack/blob/2a49e6751238633db504655d8a8eba3e433e827d/cmd/merge.go#L207-L243). Follow [upstream issue #657](https://github.com/github/gh-stack/issues/657) and drop this patch when the upstream skill covers it.

For scripts reading `gh stack view --json`, `head` and `base` can be absent. The [JSON output type](https://github.com/github/gh-stack/blob/2a49e6751238633db504655d8a8eba3e433e827d/cmd/view.go#L227-L236) omits these fields when the extension has no saved value.
