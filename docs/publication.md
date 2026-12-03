# Optional GitHub publication

Publication is off by default. A run without it needs no GitHub setup. Publication has not been run against a real GitHub repository with this release.

To turn it on:

1. Authenticate the GitHub CLI on the host with `gh auth login`, or set `GH_TOKEN`. Git gets its credentials for `github.com` from the GitHub CLI and never asks at the terminal.
2. Set `results_repository = "owner/name"` under the repository in `ultrafuzz.toml`. The repository must be private and must have a default branch.
3. Launch with `--publish`.

`--publish` without a results repository is refused before launch. Publication is decided at launch. There is no command that publishes a run that was launched without it.

A published run has the branch `ultrafuzz/<run-id>` and one pull request. The result package is copied to `attempts/<label>/runs/<run-id>/`. Publication replaces only the files that it wrote before, keeps files that other tools added, and never force-pushes. It checks out only the directory of the run, and it adds each file of the package also when an ignore rule of the results repository matches it. The published copy is the whole package: publication compresses nothing and leaves out nothing for its size. A failed publication does not start a new download or a new audit. The next `status`, `wait` or `collect` tries it again from the local package.

GitHub refuses a file above 100 MB. The publication of a package with such a file fails with the sentence of GitHub, and `status` shows it in the line `Publication failed`. The run stays collected, and the local package and its report are complete.

Merged results are never changed. A later collection of a published run can give another package: a completion record showed late, or you used `collect --force`. If the pull request was merged before that, the run stays published and the merged files stay as they are. This is not a failed publication, so the command does not fail and `watch` does not try again. The command writes one line to standard error, `status` shows the line `Not published again`, and the record keeps the reason in `publication.error`. The new package is only on your machine. This also holds when the record has no address of the pull request, for example after `recover`: the publisher finds the merged request by the branch of the run and records its address.

A run that has its pull request can have a later publication that fails for another reason. Then `status` shows both lines, `Results PR` and `Publication failed`, and the next `status`, `wait` or `collect` tries again.
