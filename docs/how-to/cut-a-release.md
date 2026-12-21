# Cut a release

Macrotide keeps no hand-written changelog. Each change is described in its
commit message and PR body, and a release's notes are generated from the PRs
merged since the previous release, with a short human summary on top.

[`.github/release.yml`](../../.github/release.yml) sorts PRs into New features
(`enhancement`), Fixes (`bug`), Documentation (`documentation`) and Other
changes. It leaves out PRs from the dependency bots and PRs labelled
`duplicate`, `invalid`, `wontfix` or with a dependency label.

## Steps

1. **Pick the version.** Tags are `v<major>.<minor>.<patch>`. While the major
   version is 0, bump the minor version for new capabilities and the patch
   version for fixes only.
2. **Label the merged PRs.** GitHub sorts PRs by label only, so a PR with no
   label lands in Other changes. List the PRs merged since the last release and
   give each a type label from its title prefix: `feat` gets `enhancement`,
   `fix` gets `bug`, `docs` gets `documentation`. Leave the rest unlabelled.

   ```bash
   gh pr list --state merged --search "merged:>=<last release date>" --limit 200
   gh pr edit <number> --add-label enhancement
   ```

3. **Tag the release commit** on `main`, signed, and push the tag:

   ```bash
   git tag -s v0.2.0 -m "v0.2.0"
   git push origin v0.2.0
   ```

4. **Draft the release** on GitHub: Releases, then "Draft a new release". Pick
   the tag, set "Previous tag" to the last release, and click **Generate release
   notes**. Save it as a draft.
5. **Write the summary.** An agent drafts three to six plain sentences above
   the generated list: what a user can now do, what got fixed that they would
   notice, and anything they must do (sign in again, reconnect an app). The
   operator reviews it and edits the generated list where a PR title reads
   badly.
6. **Publish** the draft once the operator approves it.

Steps 4 and 5 can start from the command line once the tag is pushed:

```bash
gh release create v0.2.0 --draft --generate-notes --notes-start-tag <last tag>
```

## The first release

There is no earlier tag, so the generated list would cover every PR ever
merged. Keep the summary, replace the list with the "Full Changelog" link, and
link the retired hand-kept changelog at its
[last commit](https://github.com/Sitthinut/macrotide/blob/d2df9de2653f5be820e8792e56943acd8bd4c3a7/CHANGELOG.md)
for the history before releases.
