# Optional GitHub publication

Publication is off by default. A run without it needs no GitHub setup. Publication has not been run against a real GitHub repository with this release.

To turn it on:

1. Authenticate the GitHub CLI on the host with `gh auth login`, or set `GH_TOKEN`. Git gets its credentials for `github.com` from the GitHub CLI and never asks at the terminal.
2. Set `results_repository = "owner/name"` under the repository in `ultrafuzz.toml`. The repository must be private and must have a default branch.
3. Launch with `--publish`.

`--publish` without a results repository is refused before launch. Publication is decided at launch. There is no command that publishes a run that was launched without it.

## The results repository is never an audited repository

Ultrafuzz writes a branch and a pull request to the results repository, and it never writes to a repository that it audits. So the results repository of a table must not be the repository of any `url` in `ultrafuzz.toml`. Two addresses name the same repository when both are GitHub addresses with the same owner and name. Letter case, a final `.git`, a final slash and the form of the address (`owner/name`, `https://github.com/owner/name`, `ssh://git@github.com/owner/name`, `git@github.com:owner/name`) make no difference.

There are two refusals:

- When the configuration is loaded. Every command but `init` loads it first, so no command that reads a run or launches one works until the file is changed, and a launch is refused before anything is sent to the executor and before a run is recorded. The sentence is `Config repositories.<alias>.results_repository is <value>, the audited repository of repositories.<alias> (<url>). Set it to a private repository that no repository in ultrafuzz.toml audits.`
- At each publication attempt, also a later attempt and the attempt for a run that `recover` wrote. The publisher compares the results repository of the run record with the source of the same record, and it also compares the name that GitHub answers for the results repository, which is another name after a rename or a transfer. The sentence is `Results repository <owner/name> is the audited repository of this run (<source>). Nothing was published. Set results_repository in ultrafuzz.toml to another private repository and launch again.` When only the name that GitHub answers is the source, the sentence starts `Results repository <owner/name> is <name on GitHub> on GitHub, the audited repository of this run`.

The second refusal is a failed publication: the run stays collected, the local package is complete, and nothing was cloned or pushed. The run record keeps its results repository, so a later attempt for the same run fails in the same way. Set `results_repository` to another private repository and launch a new run. [Security](security.md) states what the comparison cannot see.

A published run has the branch `ultrafuzz/<run-id>` and one pull request. The result package is copied to `attempts/<label>/runs/<run-id>/`. Publication replaces only the files that it wrote before, keeps files that other tools added, and never force-pushes. It checks out only the directory of the run, and it adds each file of the package also when an ignore rule of the results repository matches it. The published copy is the whole package: publication compresses nothing and leaves out nothing for its size. A failed publication does not start a new download or a new audit. The next `status`, `wait` or `collect` tries it again from the local package.

GitHub refuses a file above 100 MB. The publication of a package with such a file fails with the sentence of GitHub, and `status` shows it in the line `Publication failed`. The run stays collected, and the local package and its report are complete.

Merged results are never changed. A later collection of a published run can give another package: a completion record showed late, or you used `collect --force`. If the pull request was merged before that, the run stays published and the merged files stay as they are. This is not a failed publication, so the command does not fail and `watch` does not try again. The command writes one line to standard error, `status` shows the line `Not published again`, and the record keeps the reason in `publication.error`. The new package is only on your machine. This also holds when the record has no address of the pull request, for example after `recover`: the publisher finds the merged request by the branch of the run and records its address.

A run that has its pull request can have a later publication that fails for another reason. Then `status` shows both lines, `Results PR` and `Publication failed`, and the next `status`, `wait` or `collect` tries again.
